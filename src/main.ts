#!/usr/bin/env node
// Standalone service entry point. The implementation lives in:
//   provider.ts      — controller emulator, listeners, camera lifecycle
//   camera.ts        — one camera (streams, settings, zones, pairing)
//   rtsp-gateway.ts  — stable public RTSP URLs
//   http-server.ts   — HTTP API, event stream and web UI
//   mqtt-bridge.ts   — MQTT state + Home Assistant discovery
//   snapshots.ts     — snapshot capture/cache/resize
//   detections.ts    — smart-detect event engine + derived motion state
import path from 'path';
import { loadConfig } from './config';
import { setFfmpegPath } from './ffmpeg';
import { HttpApiServer } from './http-server';
import { MqttBridge } from './mqtt-bridge';
import { UnifiDirectProvider } from './provider';
import { createLogger } from './types';

const USAGE = `Usage: unifi-direct [--config <file>]

Runs the UniFi Direct service: adopts UniFi Protect cameras directly (no NVR)
and serves them as RTSP, snapshots, an HTTP API, and optional MQTT.

Options:
  -c, --config <file>  JSON config file (default: ./config.json, or $UNIFI_DIRECT_CONFIG)
  -h, --help           Show this help

See config.example.json and the README for all options and environment variables.`;

function parseArgs(argv: string[]): { config: string } {
    let config = process.env.UNIFI_DIRECT_CONFIG || 'config.json';
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '-h' || a === '--help') { console.log(USAGE); process.exit(0); }
        else if (a === '-c' || a === '--config') {
            if (!argv[i + 1]) throw new Error(`${a} needs a file path`);
            config = argv[++i];
        }
        else throw new Error(`unknown argument: ${a}\n\n${USAGE}`);
    }
    return { config: path.resolve(config) };
}

async function main() {
    const log = createLogger('unifi-direct');
    const args = parseArgs(process.argv.slice(2));
    const cfg = loadConfig(args.config);
    setFfmpegPath(cfg.ffmpegPath);
    if (cfg.source)
        log.log(`config ${cfg.source}: ${cfg.cameras.length} camera(s); data in ${cfg.dataDir}`);
    else
        log.warn(`config file ${args.config} NOT FOUND — running with no configured cameras `
            + `(cameras added in the web UI are still saved in ${cfg.dataDir})`);

    const provider = await UnifiDirectProvider.fromConfig(cfg);
    await provider.start();

    let http: HttpApiServer | undefined;
    if (cfg.httpPort) {
        http = new HttpApiServer(provider, cfg.httpPort, cfg.httpBind, cfg.httpToken);
        await http.start();
        log.log(`HTTP API and web UI on http://${cfg.httpBind || cfg.hostAddress}:${http.boundPort}/`
            + (cfg.httpToken ? ' (token required)' : ''));
    }

    let mqtt: MqttBridge | undefined;
    if (cfg.mqtt) {
        mqtt = new MqttBridge(provider, cfg.mqtt);
        await mqtt.start();
    }

    for (const cam of provider.listCameras())
        log.log(`camera ${cam.name}: ${provider.rtspUrl(cam)}`);

    let stopping = false;
    const stop = async (signal: string) => {
        if (stopping) return;
        stopping = true;
        log.log(`${signal} received, shutting down`);
        const force = setTimeout(() => process.exit(1), 10_000);
        force.unref();
        await Promise.allSettled([mqtt?.stop(), http?.stop()]);
        await provider.shutdown();
        process.exit(0);
    };
    process.on('SIGINT', () => void stop('SIGINT'));
    process.on('SIGTERM', () => void stop('SIGTERM'));
}

process.on('unhandledRejection', e => {
    console.error('unhandled rejection:', (e as Error)?.stack || e);
});

main().catch(e => {
    console.error((e as Error)?.message || e);
    process.exit(1);
});
