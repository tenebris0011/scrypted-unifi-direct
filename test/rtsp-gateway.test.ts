import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'net';
import { once } from 'events';
import { PassThrough } from 'stream';
import { startNativeServe } from '../src/native-rtsp';
import { parseTarget, RtspGateway } from '../src/rtsp-gateway';
import { flvHeader, flvTag } from './helpers';

const SPS = Buffer.from([0x67, 0x64, 0x00, 0x28, 0xac, 0x2b, 0x40]);
const PPS = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
const avcC = Buffer.concat([
    Buffer.from([1, SPS[1], SPS[2], SPS[3], 0xff, 0xe1]),
    Buffer.from([0, SPS.length]), SPS,
    Buffer.from([1, 0, PPS.length]), PPS,
]);
const avcTag = (frameType: number, pktType: number, payload: Buffer) =>
    Buffer.concat([Buffer.from([(frameType << 4) | 7, pktType, 0, 0, 0]), payload]);
const lenPrefixed = (nal: Buffer) => {
    const p = Buffer.alloc(4 + nal.length);
    p.writeUInt32BE(nal.length, 0); nal.copy(p, 4);
    return p;
};

/** Read RTSP responses (and count interleaved frames) from a socket. */
function rtspReader(sock: net.Socket) {
    let buf = Buffer.alloc(0);
    const responses: string[] = [];
    let frames = 0;
    const waiters: (() => void)[] = [];
    sock.on('data', d => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
            if (buf.length && buf[0] === 0x24) {
                if (buf.length < 4) break;
                const len = buf.readUInt16BE(2);
                if (buf.length < 4 + len) break;
                buf = buf.subarray(4 + len);
                frames++;
                continue;
            }
            const end = buf.indexOf('\r\n\r\n');
            if (end < 0) break;
            const head = buf.subarray(0, end).toString();
            const len = Number(head.match(/content-length:\s*(\d+)/i)?.[1] || 0);
            if (buf.length < end + 4 + len) break;
            responses.push(buf.subarray(0, end + 4 + len).toString());
            buf = buf.subarray(end + 4 + len);
        }
        waiters.splice(0).forEach(w => w());
    });
    const until = async (pred: () => boolean, ms = 3000) => {
        const deadline = Date.now() + ms;
        while (!pred()) {
            if (Date.now() > deadline) throw new Error('timed out');
            await new Promise<void>(r => { waiters.push(r); setTimeout(r, 50); });
        }
    };
    return { responses, frames: () => frames, until };
}

test('parseTarget splits camera/channel and ignores trackID segments', () => {
    assert.deepEqual(parseTarget('rtsp://10.0.0.5:7447/front-door/medium'),
        { camera: 'front-door', channel: 'medium', host: '10.0.0.5:7447' });
    assert.deepEqual(parseTarget('rtsp://10.0.0.5:7447/front-door/trackID=0'),
        { camera: 'front-door', channel: undefined, host: '10.0.0.5:7447' });
    assert.equal(parseTarget('rtsp://h/').camera, undefined);
});

test('gateway routes by path, rewrites Content-Base, and streams RTP', async t => {
    const flv = new PassThrough();
    const servePromise = startNativeServe({ flv, hasAudio: false });
    flv.write(Buffer.concat([
        flvHeader(),
        flvTag(9, 0, avcTag(1, 0, avcC)),
        flvTag(9, 0, avcTag(1, 1, lenPrefixed(Buffer.from([0x65, 1, 2, 3])))),
    ]));
    const serve = await servePromise;
    const lookups: [string, string | undefined][] = [];
    const gateway = new RtspGateway(0, async (camera, channel, host) => {
        lookups.push([camera, channel]);
        return camera === 'cam1' ? { handle: serve, baseUrl: `rtsp://${host}/${camera}/${channel}` } : undefined;
    }, '127.0.0.1');
    await gateway.start();
    t.after(async () => { serve.destroy(); await gateway.stop(); });
    const port = gateway.boundPort!;

    const sock = net.connect(port, '127.0.0.1');
    await once(sock, 'connect');
    t.after(() => sock.destroy());
    const r = rtspReader(sock);
    const base = `rtsp://127.0.0.1:${port}/cam1/high`;
    sock.write(`OPTIONS ${base} RTSP/1.0\r\nCSeq: 1\r\n\r\n`);
    sock.write(`DESCRIBE ${base} RTSP/1.0\r\nCSeq: 2\r\nAccept: application/sdp\r\n\r\n`);
    await r.until(() => r.responses.length >= 2);
    assert.match(r.responses[0], /^RTSP\/1.0 200 OK/);
    assert.match(r.responses[1], new RegExp(`Content-Base: ${base.replace(/[.]/g, '\\.')}/`));
    assert.match(r.responses[1], /m=video 0 RTP\/AVP 96/);
    assert.deepEqual(lookups, [['cam1', 'high']]);

    sock.write(`SETUP ${base}/trackID=0 RTSP/1.0\r\nCSeq: 3\r\nTransport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n\r\n`);
    sock.write(`PLAY ${base}/ RTSP/1.0\r\nCSeq: 4\r\n\r\n`);
    await r.until(() => r.responses.length >= 4 && r.frames() > 0);
    assert.match(r.responses[3], /^RTSP\/1.0 200 OK/);
    assert.equal(serve.clientCount, 1);
});

test('gateway answers 404, 503 and 400 for unknown, failing and malformed targets', async t => {
    const gateway = new RtspGateway(0, async camera => {
        if (camera === 'broken') throw new Error('camera offline');
        return undefined;
    }, '127.0.0.1');
    await gateway.start();
    t.after(() => gateway.stop());
    for (const [path, status] of [['nope', '404'], ['broken', '503'], ['', '404'],
        ['%ZZ', '400'], ['nope', '404']] as const) {
        const sock = net.connect(gateway.boundPort!, '127.0.0.1');
        await once(sock, 'connect');
        const r = rtspReader(sock);
        sock.write(`DESCRIBE rtsp://127.0.0.1/${path} RTSP/1.0\r\nCSeq: 7\r\n\r\n`);
        await r.until(() => r.responses.length >= 1);
        assert.match(r.responses[0], new RegExp(`^RTSP/1.0 ${status}`));
        assert.match(r.responses[0], /CSeq: 7/);
        sock.destroy();
    }
});
