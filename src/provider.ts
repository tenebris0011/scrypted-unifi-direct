import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { CameraApiClient } from './client';
import { ControllerEmulator } from './controller-emulator';
import { PushPortRegistry } from './push-registry';
import { AudioRtspServer, AUDIO_RTSP_PORT } from './audio-rtsp';
import { CHANNELS, DeviceEvent, UnifiCamera } from './camera';
import { loadOrCreateEmulatorTls } from './emulator-tls';
import { dbg, setDbgEnabled, setDbgPath } from './debug';
import { JsonFileStorage } from './storage';
import { GatewayRoute, RtspGateway, RTSP_GATEWAY_PORT } from './rtsp-gateway';
import type { CameraConfig, ServiceConfig } from './config';
import { createLogger, Logger, Setting, SettingValue } from './types';

const MGMT_PORT = 7442;

/** Lower-case, URL-safe form of a camera name for use in stream paths. */
export function slugify(name: string): string {
    return name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export interface ProviderOptions {
    hostAddress: string;
    dataDir: string;
    rtspPort?: number;
    debugLog?: boolean;
    debugLogPath?: string;
}

/**
 * Owns the controller emulator, the shared push-port listeners, the stable
 * RTSP gateway and audio endpoint, and every camera. Cameras are persisted in
 * `<dataDir>/cameras/<id>.json`; service-wide state (the emulator's TLS
 * identity) in `<dataDir>/service.json`.
 *
 * Emits `camera-added` / `camera-removed` (camera) and forwards every camera
 * change notification as `camera-event` (camera, event, data).
 */
export class UnifiDirectProvider extends EventEmitter {
    readonly console: Logger = createLogger('unifi-direct');
    private cameras = new Map<string, UnifiCamera>();
    public emulator: ControllerEmulator | undefined;
    // Shared listeners for the fixed per-track push ports (17550-17552): the
    // port identifies the track, the source IP the camera — no allocation.
    readonly pushRegistry = new PushPortRegistry();
    // Stable audio-only RTSP endpoints (17553), started lazily on first enable.
    private audioServer: AudioRtspServer | undefined;
    private gateway: RtspGateway | undefined;
    readonly storage: JsonFileStorage;
    private pairTimer: ReturnType<typeof setInterval> | undefined;
    private healthTimer: ReturnType<typeof setInterval> | undefined;
    private initialRepairTimer: ReturnType<typeof setTimeout> | undefined;
    private initRetryTimer: ReturnType<typeof setTimeout> | undefined;
    private initPromise: Promise<void> | undefined;
    private initAttempt = 0;
    private shuttingDown = false;
    private shutdownPromise: Promise<void> | undefined;

    private initError: string | undefined;

    constructor(readonly options: ProviderOptions) {
        super();
        if (options.debugLogPath) setDbgPath(options.debugLogPath);
        setDbgEnabled(!!options.debugLog);
        fs.mkdirSync(path.join(options.dataDir, 'cameras'), { recursive: true });
        this.storage = new JsonFileStorage(path.join(options.dataDir, 'service.json'));
        this.loadCameras();
    }

    /** Build from a loaded config, seeding cameras listed in it. */
    static async fromConfig(cfg: ServiceConfig): Promise<UnifiDirectProvider> {
        const provider = new UnifiDirectProvider({
            hostAddress: cfg.hostAddress,
            dataDir: cfg.dataDir,
            rtspPort: cfg.rtspPort,
            debugLog: cfg.debugLog,
            debugLogPath: cfg.debugLogPath,
        });
        for (const c of cfg.cameras) await provider.upsertConfiguredCamera(c);
        return provider;
    }

    /** Start the emulator, listeners and timers (retries on failure). */
    start(): Promise<void> {
        this.startInit();
        return this.initPromise ?? Promise.resolve();
    }

    private loadCameras() {
        const dir = path.join(this.options.dataDir, 'cameras');
        for (const f of fs.readdirSync(dir)) {
            if (!f.endsWith('.json')) continue;
            const id = f.slice(0, -5);
            try { this.attachCamera(id, new JsonFileStorage(path.join(dir, f))); }
            catch (e) { this.console.error(`cannot load camera state ${f}:`, (e as Error)?.message); }
        }
    }

    private attachCamera(id: string, storage: JsonFileStorage): UnifiCamera {
        const cam = new UnifiCamera(this, id, storage);
        for (const event of Object.values(DeviceEvent))
            cam.on(event, (data: any) => this.emit('camera-event', cam, event, data));
        this.cameras.set(id, cam);
        cam.onManagementConnectionChanged(!!this.emulator?.isOnline(cam.mac));
        return cam;
    }

    private startInit() {
        if (this.shuttingDown || this.initPromise) return;
        const running = this.init();
        this.initPromise = running;
        running.finally(() => {
            if (this.initPromise === running) this.initPromise = undefined;
        }).catch(() => { /* init handles and reports its own failures */ });
    }

    private async init() {
        if (this.shuttingDown) return;
        let emulator: ControllerEmulator | undefined;
        try {
            const tlsIdentity = await loadOrCreateEmulatorTls(this.storage, this.console);
            this.storage.flush();
            if (this.shuttingDown) return;
            emulator = new ControllerEmulator(MGMT_PORT, this.console, tlsIdentity);
            this.emulator = emulator;
            emulator.on('online', (mac: string) => {
                // handler runs inside a socket 'data' path — never let it throw.
                try {
                    if (this.shuttingDown) return;
                    this.console.log('camera online:', mac);
                    for (const cam of this.cameras.values())
                        if (cam.mac === mac) {
                            cam.onManagementConnectionChanged(true);
                            // Import any zones already on the camera FIRST (reads are only
                            // valid before applyZones overwrites the smart-detect/motion
                            // config), then re-assert our config over the live mgmt session.
                            cam.importCameraZones()
                                .then(() => cam.applyZones())
                                .then(() => cam.applyAudioTuning())
                                .then(() => cam.applySsh())
                                .then(() => cam.warmStreams())
                                .catch(e => dbg('online import/apply failed', mac, (e as Error)?.message));
                        }
                } catch (e) { dbg('online handler failed', mac, (e as Error)?.message); }
            });
            emulator.on('offline', (mac: string) => {
                // Management can reconnect independently of an active media push.
                // Publish online=false immediately, but only reap streams already
                // known dead instead of disrupting healthy viewers.
                try {
                    if (this.shuttingDown) return;
                    this.console.log('camera offline:', mac);
                    for (const cam of this.cameras.values())
                        if (cam.mac === mac) {
                            cam.onManagementConnectionChanged(false);
                            cam.reapDeadStreams();
                        }
                } catch (e) { dbg('offline handler failed', mac, (e as Error)?.message); }
            });
            emulator.on('event', (mac: string, fn: string, payload: any) => {
                try {
                    if (this.shuttingDown) return;
                    for (const cam of this.cameras.values())
                        if (cam.mac === mac) {
                            try { cam.onCameraEvent(fn, payload); }
                            catch (e) { dbg('event handler failed', mac, fn, (e as Error)?.message); }
                        }
                } catch (e) { dbg('event handler failed', mac, fn, (e as Error)?.message); }
            });
            await emulator.start();
            if (this.shuttingDown || this.emulator !== emulator) {
                emulator.removeAllListeners();
                await emulator.stop();
                return;
            }

            if (!this.gateway) {
                const gateway = new RtspGateway(this.options.rtspPort ?? RTSP_GATEWAY_PORT,
                    (camera, channel, host) => this.resolveGatewayRoute(camera, channel, host));
                this.gateway = gateway;
                await gateway.start().catch(e => {
                    if (this.gateway === gateway) this.gateway = undefined;
                    throw e;
                });
            }
            if (this.shuttingDown) return;
            // bring the audio endpoint up if any camera has it enabled
            if ([...this.cameras.values()].some(c => c.audioEndpointEnabled))
                this.ensureAudioRtspServer().catch(e => this.console.warn('audio rtsp endpoint failed to start:', (e as Error)?.message));
            // periodically (re)pair cameras that aren't connected (handles reboots/backoff)
            this.pairTimer = setInterval(() => { void this.repairAll(); }, 30000);
            this.initialRepairTimer = setTimeout(() => {
                this.initialRepairTimer = undefined;
                void this.repairAll();
            }, 3000);
            // health watchdog: reap dead/stalled/idle streams; re-warm the rest.
            this.healthTimer = setInterval(() => this.reapAll(), 15000);
            this.initAttempt = 0;
            this.initError = undefined;
            this.console.log(`controller emulator listening on ${MGMT_PORT}; RTSP on ${this.gateway?.boundPort}`);
        } catch (e) {
            // e.g. EADDRINUSE while an old process lingers. Retry with backoff
            // rather than sitting dead until manually restarted.
            try {
                emulator?.removeAllListeners();
                await emulator?.stop();
            } catch { }
            if (this.emulator === emulator) this.emulator = undefined;
            this.clearRunTimers();
            if (this.shuttingDown) return;
            const delay = Math.min(15_000 * 2 ** this.initAttempt++, 120_000);
            this.initError = (e as Error)?.message ?? String(e);
            this.console.error(`init failed (retrying in ${delay / 1000}s):`, this.initError);
            this.initRetryTimer = setTimeout(() => {
                this.initRetryTimer = undefined;
                this.startInit();
            }, delay);
        }
    }

    private clearRunTimers() {
        clearInterval(this.pairTimer);
        clearInterval(this.healthTimer);
        clearTimeout(this.initialRepairTimer);
        this.pairTimer = undefined;
        this.healthTimer = undefined;
        this.initialRepairTimer = undefined;
    }

    private clearAllTimers() {
        this.clearRunTimers();
        clearTimeout(this.initRetryTimer);
        this.initRetryTimer = undefined;
    }

    private async repairAll() {
        if (this.shuttingDown) return;
        for (const cam of this.cameras.values()) {
            if (this.shuttingDown) return;
            try { await cam.ensurePaired(); } catch { }
        }
    }

    private reapAll() {
        if (this.shuttingDown) return;
        for (const cam of this.cameras.values()) {
            try { cam.reapDeadStreams(); } catch { }
            cam.warmStreams?.().catch(() => { });
        }
    }

    getPushAddress(): string | undefined {
        return this.options.hostAddress || undefined;
    }

    /** Stable public RTSP URL of a camera's primary (or named) channel. */
    rtspUrl(cam: UnifiCamera, channel?: string): string {
        const port = this.options.rtspPort ?? RTSP_GATEWAY_PORT;
        return `rtsp://${this.getPushAddress() || '<host-address>'}:${port}/${this.publicId(cam)}${channel ? `/${channel}` : ''}`;
    }

    /** The path segment used for a camera in URLs: its name slug if unique,
     * otherwise its id. The MAC and id are always accepted as well. */
    publicId(cam: UnifiCamera): string {
        const slug = slugify(cam.name);
        if (slug && [...this.cameras.values()].filter(c => slugify(c.name) === slug).length === 1)
            return slug;
        return cam.id;
    }

    /** Find a camera by id, MAC (any separators/case) or name slug. */
    findCamera(ref: string): UnifiCamera | undefined {
        const byId = this.cameras.get(ref);
        if (byId) return byId;
        const mac = ref.replace(/[:-]/g, '').toUpperCase();
        const slug = slugify(ref);
        for (const cam of this.cameras.values())
            if ((cam.mac && cam.mac === mac) || (slug && slugify(cam.name) === slug)) return cam;
        return undefined;
    }

    listCameras(): UnifiCamera[] {
        return [...this.cameras.values()];
    }

    private async resolveGatewayRoute(ref: string, channel: string | undefined, host: string): Promise<GatewayRoute | undefined> {
        const cam = this.findCamera(ref);
        if (!cam) return undefined;
        if (channel && !CHANNELS[channel] && channel !== 'main' && channel !== 'sub') return undefined;
        const { stream } = await cam.getVideoStream({ id: channel });
        const handle = stream.serveHandle;
        if (!handle) throw new Error('stream has no serve handle');
        return { handle, baseUrl: `rtsp://${host}/${encodeURIComponent(ref)}${channel ? `/${channel}` : ''}` };
    }

    /** Start the shared audio-only RTSP listener (idempotent). */
    ensureAudioRtspServer(): Promise<void> {
        if (this.shuttingDown)
            return Promise.reject(new Error('service is shutting down'));
        if (!this.audioServer)
            this.audioServer = new AudioRtspServer(AUDIO_RTSP_PORT, key => this.resolveAudioSource(key));
        return this.audioServer.start();
    }

    /** URL path key (normalized MAC) → live serve handle of that camera's
     *  configured stream. Only cameras with the endpoint enabled resolve. */
    private async resolveAudioSource(key: string) {
        for (const cam of this.cameras.values()) {
            if (cam.mac !== key || !cam.audioEndpointEnabled) continue;
            return cam.audioSource();
        }
        return undefined;
    }

    status() {
        const online = this.emulator?.onlineMacs() ?? [];
        return {
            emulator: this.initError ? `failed: ${this.initError} (retrying)` : this.emulator ? 'listening' : 'starting',
            managementPort: MGMT_PORT,
            rtspPort: this.gateway?.boundPort ?? this.options.rtspPort ?? RTSP_GATEWAY_PORT,
            hostAddress: this.getPushAddress(),
            camerasConnected: online.length,
            camerasKnown: this.cameras.size,
        };
    }

    // ---- camera management ----
    /** Fields the HTTP API asks for when adding a camera. */
    getCreateDeviceSettings(): Setting[] {
        return [
            { key: 'host', title: 'Camera IP / Host', type: 'string', placeholder: '192.168.1.50' },
            { key: 'username', title: 'Username', type: 'string', placeholder: 'ubnt' },
            { key: 'password', title: 'Password', type: 'password' },
            { key: 'name', title: 'Name (optional)', type: 'string' },
        ];
    }

    /** Probe a camera, persist it, and start pairing. Returns the camera. */
    async createDevice(settings: Record<string, SettingValue>): Promise<UnifiCamera> {
        if (this.shuttingDown) throw new Error('service is shutting down');
        const host = String(settings.host || '').trim();
        const username = String(settings.username || '').trim();
        const password = String(settings.password || '');
        if (!host) throw new Error('camera IP/host is required');
        if (!username || !password) throw new Error('camera username and password are required');
        const existing = [...this.cameras.values()].find(c => c.storage.getItem('host') === host);
        if (existing) throw new Error(`camera ${host} already exists (${existing.id})`);

        const probe = new CameraApiClient(host, username, password, this.console);
        let status;
        let mac;
        try {
            status = await probe.getStatus();
            mac = await probe.getMac();
        } finally {
            // The probe owns a keep-alive HTTPS agent; never leave its pooled
            // socket behind.
            probe.destroy();
        }
        const name = String(settings.name || '').trim() || status.hostName || status.board?.name || host;
        const cam = this.addCamera({ host, username, password, name }, mac);
        this.console.log(`added ${name} (${host}) mac=${mac}`);
        return cam;
    }

    private newCameraId(mac: string | undefined, host: string): string {
        const base = (mac || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase() || slugify(host) || 'camera';
        let id = base;
        for (let i = 2; this.cameras.has(id); i++) id = `${base}-${i}`;
        return id;
    }

    private addCamera(c: CameraConfig, mac?: string): UnifiCamera {
        const id = this.newCameraId(mac, c.host);
        const storage = new JsonFileStorage(path.join(this.options.dataDir, 'cameras', `${id}.json`));
        storage.setItem('host', c.host);
        storage.setItem('username', c.username);
        storage.setItem('password', c.password);
        if (c.name) storage.setItem('name', c.name);
        if (mac) storage.setItem('mac', mac);
        storage.flush();
        const cam = this.attachCamera(id, storage);
        this.emit('camera-added', cam);
        if (this.emulator) cam.ensurePaired().catch(() => { });
        return cam;
    }

    /** Reconcile one camera from the config file: add it if unknown, keep its
     * credentials in sync, and seed its initial settings once. */
    async upsertConfiguredCamera(c: CameraConfig): Promise<UnifiCamera> {
        let cam = [...this.cameras.values()].find(x => x.storage.getItem('host') === c.host);
        if (!cam) cam = this.addCamera(c);
        else {
            for (const key of ['username', 'password'] as const)
                if (cam.storage.getItem(key) !== c[key]) await cam.putSetting(key, c[key]);
            if (c.name && !cam.storage.getItem('name')) cam.storage.setItem('name', c.name);
        }
        if (c.settings && cam.storage.getItem('configSeeded') !== 'true') {
            for (const [key, value] of Object.entries(c.settings)) {
                try { await cam.putSetting(key, value); }
                catch (e) { this.console.warn(`config setting ${key} for ${c.host} rejected:`, (e as Error)?.message); }
            }
            cam.storage.setItem('configSeeded', 'true');
        }
        return cam;
    }

    async removeCamera(ref: string): Promise<boolean> {
        const cam = this.findCamera(ref);
        if (!cam) return false;
        // Remove first so an emulator event racing release cannot call back
        // into a half-disposed camera.
        this.cameras.delete(cam.id);
        cam.removeAllListeners();
        await cam.release();
        (cam.storage as JsonFileStorage).destroy?.();
        this.emit('camera-removed', cam);
        return true;
    }

    /** Idempotent owner cleanup: stops timers, cameras and every listener,
     * resolving once all ports are released. */
    shutdown(): Promise<void> {
        if (!this.shutdownPromise) {
            this.shuttingDown = true;
            this.shutdownPromise = this.shutdownResources();
        }
        return this.shutdownPromise;
    }

    /** Alias of shutdown(). */
    release(): Promise<void> {
        return this.shutdown();
    }

    private async shutdownResources(): Promise<void> {
        this.clearAllTimers();

        const emulator = this.emulator;
        this.emulator = undefined;
        // Stop new socket callbacks before releasing the camera objects they
        // reference. In-flight async apply operations observe camera.released.
        emulator?.removeAllListeners();

        const cameras = [...this.cameras.values()];
        this.cameras.clear();
        await Promise.allSettled(cameras.map(cam => cam.release()));
        for (const cam of cameras) {
            try { (cam.storage as any)?.flush?.(); } catch { }
        }
        try { (this.storage as any)?.flush?.(); } catch { }

        const gateway = this.gateway;
        this.gateway = undefined;
        await gateway?.stop();

        const audioServer = this.audioServer;
        this.audioServer = undefined;
        await audioServer?.stop();

        try { await emulator?.stop(); } catch { }
        await this.pushRegistry.close();
    }
}
