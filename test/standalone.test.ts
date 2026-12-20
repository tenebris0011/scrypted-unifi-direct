import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { JsonFileStorage } from '../src/storage';
import { loadConfig, validateConfig } from '../src/config';
import { slugify, UnifiDirectProvider } from '../src/provider';
import { HttpApiServer } from '../src/http-server';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'unifi-direct-test-'));

test('JsonFileStorage persists atomically and reloads', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'nested', 'state.json');
    const a = new JsonFileStorage(file);
    a.setItem('k', 'v');
    a.setItem('n', '1');
    a.removeItem('n');
    assert.equal(a.getItem('k'), 'v');
    assert.equal(a.getItem('missing'), null);
    a.flush();
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const b = new JsonFileStorage(file);
    assert.equal(b.getItem('k'), 'v');
    assert.equal(b.getItem('n'), null);
    b.destroy();
    assert.equal(fs.existsSync(file), false);
});

test('config loads file, applies env overrides, and validates cameras', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({
        hostAddress: '10.0.0.2', httpToken: 'secret',
        cameras: [{ host: '10.0.0.10', username: 'u', password: 'p' }],
    }));
    const saved = { ...process.env };
    try {
        process.env.UNIFI_DIRECT_RTSP_PORT = '8554';
        const cfg = loadConfig(file);
        assert.equal(cfg.hostAddress, '10.0.0.2');
        assert.equal(cfg.rtspPort, 8554);
        assert.equal(cfg.httpPort, 7880);
        assert.equal(cfg.dataDir, path.join(dir, 'data'));
        assert.equal(cfg.cameras.length, 1);

        fs.writeFileSync(file, JSON.stringify({ hostAddress: 'x', cameras: [{ host: 'h' }] }));
        assert.throws(() => loadConfig(file), /username and password/);
        fs.writeFileSync(file, JSON.stringify({ cameras: [] }));
        delete process.env.UNIFI_DIRECT_HOST_ADDRESS;
        assert.throws(() => loadConfig(file), /hostAddress is required/);
    } finally {
        process.env = saved;
    }
});

test('config requires a real HTTP token unless the API is off or loopback-only', () => {
    const base = { hostAddress: '10.0.0.2', dataDir: '/tmp', rtspPort: 7447, httpPort: 7880, cameras: [] };
    assert.throws(() => validateConfig(base), /needs a token/);
    for (const httpBind of ['0.0.0.0', '10.0.0.2', '127.example.com'])
        assert.throws(() => validateConfig({ ...base, httpBind }), /needs a token/);
    assert.throws(() => validateConfig({ ...base, httpToken: 'change-me' }), /example value/);
    validateConfig({ ...base, httpToken: 'secret' });
    validateConfig({ ...base, httpPort: 0 });
    for (const httpBind of ['127.0.0.1', '::1', 'localhost']) validateConfig({ ...base, httpBind });
});

test('slugify produces URL-safe camera names', () => {
    assert.equal(slugify('Front Door'), 'front-door');
    assert.equal(slugify('  Garten / Süd  '), 'garten-sud');
});

function request(port: number, method: string, p: string, body?: any, token?: string) {
    return new Promise<{ status: number; body: any; type?: string }>((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port, method, path: p,
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        }, res => {
            const chunks: Buffer[] = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString();
                let parsed: any = text;
                try { parsed = JSON.parse(text); } catch { }
                resolve({ status: res.statusCode!, body: parsed, type: res.headers['content-type'] });
            });
        });
        req.on('error', reject);
        req.end(body ? JSON.stringify(body) : undefined);
    });
}

test('provider persists cameras and the HTTP API exposes them with auth', async t => {
    const dataDir = tmpDir();
    const provider = await UnifiDirectProvider.fromConfig({
        hostAddress: '10.0.0.2', dataDir, rtspPort: 7447, httpPort: 0,
        cameras: [{ host: '10.0.0.10', username: 'u', password: 'p', name: 'Front Door', settings: { substream: 'medium' } }],
    });
    // Not started: no emulator/ports, but camera state is fully usable.
    const [cam] = provider.listCameras();
    assert.equal(cam.name, 'Front Door');
    assert.equal(cam.storage.getItem('substream'), 'medium');
    assert.equal(provider.findCamera('front-door'), cam);
    assert.equal(provider.rtspUrl(cam), 'rtsp://10.0.0.2:7447/front-door');
    await assert.rejects(cam.putSetting('mac', 'AABBCCDDEEFF'), /read-only/);

    const api = new HttpApiServer(provider, 0, '127.0.0.1', 'secret');
    await api.start();
    t.after(async () => { await api.stop(); await provider.shutdown(); });
    const port = api.boundPort!;

    assert.equal((await request(port, 'GET', '/api/cameras')).status, 401);
    const ui = await request(port, 'GET', '/');
    assert.equal(ui.status, 200);
    assert.match(ui.type!, /text\/html/);

    const list = await request(port, 'GET', '/api/cameras', undefined, 'secret');
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].name, 'Front Door');
    assert.equal(list.body[0].publicId, 'front-door');

    const bad = await request(port, 'PUT', `/api/cameras/${cam.id}/settings`, { status: 'x' }, 'secret');
    assert.equal(bad.status, 400);
    assert.match(bad.body.errors.status, /read-only/);
    assert.equal((await request(port, 'GET', '/api/cameras/nope', undefined, 'secret')).status, 404);
    assert.equal((await request(port, 'POST', '/api/cameras', { host: '' }, 'secret')).status, 400);

    // A new host never inherits the stored password, and nothing else in a
    // rejected request is applied.
    const settingsPath = `/api/cameras/${cam.id}/settings`;
    for (const extra of [{}, { password: '' }]) {
        const moved = await request(port, 'PUT', settingsPath, { host: '10.0.0.66', name: 'Moved', ...extra }, 'secret');
        assert.equal(moved.status, 400);
        assert.match(moved.body.errors.host, /requires the camera password/);
    }
    assert.equal(cam.storage.getItem('host'), '10.0.0.10');
    assert.equal(cam.name, 'Front Door');
    // With a password it is accepted, and the password is stored before the host.
    const applied: string[] = [];
    const putSetting = cam.putSetting;
    cam.putSetting = async key => { applied.push(key); };
    (cam as any).getClient = () => ({ getStatus: async () => { throw new Error('offline'); }, inLoginBackoff: false });
    const ok = await request(port, 'PUT', settingsPath, { host: '10.0.0.66', password: 'new' }, 'secret');
    cam.putSetting = putSetting;
    assert.equal(ok.status, 200);
    assert.deepEqual(applied, ['password', 'host']);

    // State survives a restart of the provider.
    await provider.shutdown();
    const again = new UnifiDirectProvider({ hostAddress: '10.0.0.2', dataDir });
    t.after(() => again.shutdown());
    const [reloaded] = again.listCameras();
    assert.equal(reloaded.name, 'Front Door');
    assert.equal(reloaded.storage.getItem('password'), 'p');

    assert.equal(await again.removeCamera('front-door'), true);
    assert.equal(again.listCameras().length, 0);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'cameras')), []);
});

test('camera settings never echo the stored password and ignore an empty one', async t => {
    const dataDir = tmpDir();
    const provider = await UnifiDirectProvider.fromConfig({
        hostAddress: '10.0.0.2', dataDir, rtspPort: 7447, httpPort: 0,
        cameras: [{ host: '127.0.0.9', username: 'u', password: 'hunter2' }],
    });
    t.after(() => provider.shutdown());
    const [cam] = provider.listCameras();
    // Unreachable camera: getSettings still returns the connection group.
    (cam as any).getClient = () => ({ getStatus: async () => { throw new Error('offline'); }, inLoginBackoff: false });
    const settings = await cam.getSettings();
    const pw = settings.find(s => s.key === 'password')!;
    assert.equal(pw.value, '');
    assert.ok(!JSON.stringify(settings).includes('hunter2'));
    await cam.putSetting('password', '');
    assert.equal(cam.storage.getItem('password'), 'hunter2');
});
