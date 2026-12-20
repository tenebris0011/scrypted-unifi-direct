import fs from 'fs';
import path from 'path';

export interface CameraConfig {
    /** Camera IP or hostname. */
    host: string;
    username: string;
    password: string;
    /** Friendly name; also usable (slugified) in RTSP/HTTP URLs. */
    name?: string;
    /**
     * Any per-camera setting key (as shown by GET /api/cameras/:id/settings),
     * applied once when the camera is first seen. Later changes made through
     * the API/UI persist in the data directory and take precedence.
     */
    settings?: Record<string, string | number | boolean | string[]>;
}

export interface MqttConfig {
    url: string;
    username?: string;
    password?: string;
    /** Topic prefix (default `unifi-direct`). */
    topicPrefix?: string;
    /** Publish Home Assistant MQTT discovery (default true). */
    homeAssistantDiscovery?: boolean;
    /** Discovery prefix (default `homeassistant`). */
    discoveryPrefix?: string;
}

export interface ServiceConfig {
    /** IP of this host as the cameras reach it (required). */
    hostAddress: string;
    /** Directory for persistent state: TLS identity, camera settings, zones. */
    dataDir: string;
    /** Stable public RTSP port for video+audio streams. */
    rtspPort: number;
    /** HTTP API / web UI port (0 disables). */
    httpPort: number;
    /** Optional bind address for the HTTP API (default all interfaces). */
    httpBind?: string;
    /** Bearer token / basic-auth password protecting the HTTP API. Required
     * unless the API is disabled or bound to loopback. */
    httpToken?: string;
    /** ffmpeg executable for snapshot decode/resize. */
    ffmpegPath?: string;
    /** Mirror diagnostic events to a file. */
    debugLog?: boolean;
    debugLogPath?: string;
    cameras: CameraConfig[];
    mqtt?: MqttConfig;
    /** Absolute path of the config file that was read; undefined if none was found. */
    source?: string;
}

const DEFAULTS = {
    rtspPort: 7447,
    httpPort: 7880,
    debugLog: false,
};

/** Token shipped in config.example.json; public, so never accepted. */
const EXAMPLE_HTTP_TOKEN = 'change-me';

function isLoopback(bind: string | undefined): boolean {
    return !!bind && (bind === 'localhost' || bind === '::1' || /^127(\.\d{1,3}){3}$/.test(bind));
}

function envNumber(name: string): number | undefined {
    const v = process.env[name];
    if (v === undefined || v === '') return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`${name} must be a port number`);
    return n;
}

/**
 * Load configuration from a JSON file (if present), then apply environment
 * overrides (handy for containers). Precedence: env > file > defaults.
 */
export function loadConfig(file: string | undefined): ServiceConfig {
    let raw: any = {};
    let source: string | undefined;
    if (file) {
        try {
            raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            source = path.resolve(file);
        } catch (e: any) {
            if (e?.code !== 'ENOENT') throw new Error(`cannot read config ${file}: ${e?.message || e}`);
        }
        if (source && (!raw || typeof raw !== 'object' || Array.isArray(raw)))
            throw new Error(`config ${file} must contain a JSON object`);
    }
    const env = process.env;
    const cfg: ServiceConfig = {
        hostAddress: env.UNIFI_DIRECT_HOST_ADDRESS || raw.hostAddress || '',
        dataDir: path.resolve(env.UNIFI_DIRECT_DATA_DIR || raw.dataDir
            || (file ? path.join(path.dirname(path.resolve(file)), 'data') : './data')),
        rtspPort: envNumber('UNIFI_DIRECT_RTSP_PORT') ?? raw.rtspPort ?? DEFAULTS.rtspPort,
        httpPort: envNumber('UNIFI_DIRECT_HTTP_PORT') ?? raw.httpPort ?? DEFAULTS.httpPort,
        httpBind: env.UNIFI_DIRECT_HTTP_BIND || raw.httpBind || undefined,
        httpToken: env.UNIFI_DIRECT_HTTP_TOKEN || raw.httpToken || undefined,
        ffmpegPath: env.FFMPEG_PATH || raw.ffmpegPath || undefined,
        debugLog: env.UNIFI_DIRECT_DEBUG_LOG ? env.UNIFI_DIRECT_DEBUG_LOG === 'true' : (raw.debugLog ?? DEFAULTS.debugLog),
        debugLogPath: env.UNIFI_DIRECT_DEBUG_LOG_PATH || raw.debugLogPath || undefined,
        cameras: Array.isArray(raw.cameras) ? raw.cameras : [],
        mqtt: raw.mqtt,
        source,
    };
    if (env.UNIFI_DIRECT_MQTT_URL)
        cfg.mqtt = {
            ...(cfg.mqtt || {}),
            url: env.UNIFI_DIRECT_MQTT_URL,
            username: env.UNIFI_DIRECT_MQTT_USERNAME || cfg.mqtt?.username,
            password: env.UNIFI_DIRECT_MQTT_PASSWORD || cfg.mqtt?.password,
        };
    validateConfig(cfg);
    return cfg;
}

export function validateConfig(cfg: ServiceConfig) {
    if (!cfg.hostAddress)
        throw new Error('hostAddress is required: the IP of this host as the cameras reach it (or set UNIFI_DIRECT_HOST_ADDRESS)'
            + (cfg.source ? '' : '. No config file was found — pass --config <file> or set UNIFI_DIRECT_CONFIG'));
    for (const [i, c] of cfg.cameras.entries()) {
        if (!c || typeof c !== 'object') throw new Error(`cameras[${i}] must be an object`);
        if (!c.host) throw new Error(`cameras[${i}].host is required`);
        if (!c.username || !c.password) throw new Error(`cameras[${i}] (${c.host}) needs username and password`);
    }
    if (cfg.httpPort) {
        const how = 'set httpToken (or UNIFI_DIRECT_HTTP_TOKEN) to a long random value, e.g. from `openssl rand -hex 32`';
        if (cfg.httpToken === EXAMPLE_HTTP_TOKEN)
            throw new Error(`httpToken is still the example value: ${how}`);
        if (!cfg.httpToken && !isLoopback(cfg.httpBind))
            throw new Error(`the HTTP API needs a token when it is reachable from the network: ${how}, `
                + 'or set httpBind to 127.0.0.1, or httpPort to 0 to disable the API');
    }
    if (cfg.mqtt && !cfg.mqtt.url) throw new Error('mqtt.url is required when mqtt is configured');
}
