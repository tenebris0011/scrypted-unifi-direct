import type { MqttClient } from 'mqtt';
import type { UnifiCamera } from './camera';
import type { MqttConfig } from './config';
import type { UnifiDirectProvider } from './provider';
import type { ObjectsDetected } from './types';
import { createLogger } from './types';

/** An object class sensor turns off this long after its last detection. The
 * detection engine re-emits every ~2 s while an object is present. */
const OBJECT_OFF_DELAY_MS = 10_000;
const CLASSES = ['person', 'vehicle', 'animal', 'package'];

/**
 * Publishes camera state to MQTT, with optional Home Assistant discovery.
 *
 *   <prefix>/status                       online | offline (service, retained)
 *   <prefix>/<camera>/online              ON | OFF (retained)
 *   <prefix>/<camera>/motion              ON | OFF (retained)
 *   <prefix>/<camera>/<class>             ON | OFF per object class (retained)
 *   <prefix>/<camera>/detection           JSON per detection update
 *   <prefix>/<camera>/snapshot            JPEG at the start of each motion event
 *   <prefix>/<camera>/rtsp                primary RTSP URL (retained)
 *
 * `<camera>` is the camera id (its MAC unless it was added without one).
 */
export class MqttBridge {
    private client: MqttClient | undefined;
    private log = createLogger('mqtt');
    private objectTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly prefix: string;
    private readonly discovery: boolean;
    private readonly discoveryPrefix: string;

    private readonly onEvent = (cam: UnifiCamera, event: string, data: any) => {
        try {
            if (event === 'online') this.publishState(cam, 'online', data ? 'ON' : 'OFF');
            else if (event === 'motion') {
                this.publishState(cam, 'motion', data ? 'ON' : 'OFF');
                if (data) this.publishSnapshot(cam);
            } else if (event === 'detection') this.onDetection(cam, data as ObjectsDetected);
        } catch (e) { this.log.warn('publish failed:', (e as Error)?.message); }
    };
    private readonly onAdded = (cam: UnifiCamera) => this.announce(cam);
    private readonly onRemoved = (cam: UnifiCamera) => this.unannounce(cam);

    constructor(private provider: UnifiDirectProvider, private cfg: MqttConfig) {
        this.prefix = (cfg.topicPrefix || 'unifi-direct').replace(/\/+$/, '');
        this.discovery = cfg.homeAssistantDiscovery !== false;
        this.discoveryPrefix = (cfg.discoveryPrefix || 'homeassistant').replace(/\/+$/, '');
    }

    async start(): Promise<void> {
        const mqtt = await import('mqtt');
        const client = mqtt.connect(this.cfg.url, {
            username: this.cfg.username,
            password: this.cfg.password,
            clientId: `unifi-direct-${Math.random().toString(16).slice(2, 10)}`,
            will: { topic: `${this.prefix}/status`, payload: Buffer.from('offline'), retain: true, qos: 1 },
            reconnectPeriod: 5000,
        });
        this.client = client;
        client.on('connect', () => {
            this.log.log('connected to', this.cfg.url.replace(/\/\/[^@/]*@/, '//***@'));
            client.publish(`${this.prefix}/status`, 'online', { retain: true, qos: 1 });
            for (const cam of this.provider.listCameras()) this.announce(cam);
            if (this.discovery)
                client.subscribe(`${this.discoveryPrefix}/status`);
        });
        // Home Assistant restarted: re-send discovery and current state.
        client.on('message', (topic, payload) => {
            if (topic === `${this.discoveryPrefix}/status` && payload.toString() === 'online')
                for (const cam of this.provider.listCameras()) this.announce(cam);
        });
        client.on('error', e => this.log.warn('error:', e.message));
        this.provider.on('camera-event', this.onEvent);
        this.provider.on('camera-added', this.onAdded);
        this.provider.on('camera-removed', this.onRemoved);
    }

    async stop(): Promise<void> {
        this.provider.off('camera-event', this.onEvent);
        this.provider.off('camera-added', this.onAdded);
        this.provider.off('camera-removed', this.onRemoved);
        for (const t of this.objectTimers.values()) clearTimeout(t);
        this.objectTimers.clear();
        const client = this.client;
        this.client = undefined;
        if (!client) return;
        await new Promise<void>(resolve => {
            client.publish(`${this.prefix}/status`, 'offline', { retain: true, qos: 1 }, () => {
                client.end(false, {}, () => resolve());
            });
            setTimeout(resolve, 2000).unref?.();
        });
    }

    private topic(cam: UnifiCamera, leaf: string) {
        return `${this.prefix}/${cam.id}/${leaf}`;
    }

    private publishState(cam: UnifiCamera, leaf: string, value: string) {
        this.client?.publish(this.topic(cam, leaf), value, { retain: true, qos: 1 });
    }

    private onDetection(cam: UnifiCamera, d: ObjectsDetected) {
        this.client?.publish(this.topic(cam, 'detection'), JSON.stringify(d), { qos: 0 });
        for (const det of d.detections || []) {
            const cls = det.className;
            if (!CLASSES.includes(cls)) continue;
            const key = `${cam.id}/${cls}`;
            if (!this.objectTimers.has(key)) this.publishState(cam, cls, 'ON');
            clearTimeout(this.objectTimers.get(key));
            this.objectTimers.set(key, setTimeout(() => {
                this.objectTimers.delete(key);
                this.publishState(cam, cls, 'OFF');
            }, OBJECT_OFF_DELAY_MS));
        }
    }

    private publishSnapshot(cam: UnifiCamera) {
        cam.takePicture({ reason: 'event' })
            .then(jpeg => this.client?.publish(this.topic(cam, 'snapshot'), jpeg, { retain: true, qos: 0 }))
            .catch(e => this.log.warn(`snapshot for ${cam.name} failed:`, (e as Error)?.message));
    }

    /** Publish current state and (optionally) Home Assistant discovery. */
    private announce(cam: UnifiCamera) {
        const client = this.client;
        if (!client?.connected) return;
        this.publishState(cam, 'online', cam.online ? 'ON' : 'OFF');
        this.publishState(cam, 'motion', cam.motionDetected ? 'ON' : 'OFF');
        for (const cls of CLASSES)
            if (!this.objectTimers.has(`${cam.id}/${cls}`)) this.publishState(cam, cls, 'OFF');
        client.publish(this.topic(cam, 'rtsp'), this.provider.rtspUrl(cam), { retain: true, qos: 1 });
        if (!this.discovery) return;

        const uid = `unifi_direct_${cam.id.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
        const device = {
            identifiers: [uid],
            name: cam.name,
            manufacturer: 'Ubiquiti',
            model: 'UniFi Protect camera (direct)',
            ...(cam.mac ? { connections: [['mac', cam.mac.replace(/(..)(?!$)/g, '$1:').toLowerCase()]] } : {}),
        };
        const availability = { availability_topic: `${this.prefix}/status` };
        const sensor = (component: string, objectId: string, config: Record<string, any>) =>
            client.publish(`${this.discoveryPrefix}/${component}/${uid}/${objectId}/config`,
                JSON.stringify({ ...availability, device, unique_id: `${uid}_${objectId}`, ...config }),
                { retain: true, qos: 1 });

        sensor('binary_sensor', 'online', {
            name: 'Connected', device_class: 'connectivity', entity_category: 'diagnostic',
            state_topic: this.topic(cam, 'online'),
        });
        sensor('binary_sensor', 'motion', {
            name: 'Motion', device_class: 'motion', state_topic: this.topic(cam, 'motion'),
        });
        for (const cls of CLASSES)
            sensor('binary_sensor', cls, {
                name: cls[0].toUpperCase() + cls.slice(1), device_class: 'occupancy',
                state_topic: this.topic(cam, cls),
            });
        sensor('camera', 'snapshot', {
            name: 'Event snapshot', topic: this.topic(cam, 'snapshot'),
        });
    }

    private unannounce(cam: UnifiCamera) {
        const client = this.client;
        if (!client?.connected) return;
        for (const leaf of ['online', 'motion', 'rtsp', 'snapshot', ...CLASSES])
            client.publish(this.topic(cam, leaf), '', { retain: true });
        if (!this.discovery) return;
        const uid = `unifi_direct_${cam.id.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
        for (const [component, objectId] of [
            ['binary_sensor', 'online'], ['binary_sensor', 'motion'], ['camera', 'snapshot'],
            ...CLASSES.map(c => ['binary_sensor', c]),
        ])
            client.publish(`${this.discoveryPrefix}/${component}/${uid}/${objectId}/config`, '', { retain: true });
    }
}
