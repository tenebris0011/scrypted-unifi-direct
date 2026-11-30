/**
 * Small, host-neutral data types shared by the camera, settings, zones,
 * detections and snapshot modules. They replace the handful of Scrypted SDK
 * types the code used to import, so the service runs as a plain Node process.
 */

export type SettingValue = undefined | null | string | number | boolean | string[] | number[] | [number, number][];

/** One user-facing configuration control. The HTTP API returns these and the
 * built-in web UI renders them generically, grouped by `group`. */
export interface Setting {
    key: string;
    title?: string;
    group?: string;
    description?: string;
    placeholder?: string;
    type?: 'string' | 'password' | 'number' | 'boolean' | 'integer' | 'button' | 'clippath' | 'textarea';
    readonly?: boolean;
    choices?: string[];
    combobox?: boolean;
    multiple?: boolean;
    range?: [number, number];
    value?: SettingValue;
}

/** Key/value persistence (the subset of the Web Storage API the code uses). */
export interface KeyValueStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

export interface ObjectDetectionResult {
    className: string;
    score: number;
    /** [x, y, width, height] in `inputDimensions` pixel space. */
    boundingBox?: [number, number, number, number];
    /** Camera tracker id, stable across one object's event. */
    id?: string;
    zones?: string[];
}

export interface ObjectsDetected {
    timestamp: number;
    detections?: ObjectDetectionResult[];
    inputDimensions?: [number, number];
}

export interface RequestPictureOptions {
    id?: string;
    reason?: 'event' | 'periodic' | 'user';
    periodicRequest?: boolean;
    timeout?: number;
    picture?: { width?: number; height?: number };
}

export interface Logger {
    log(...args: any[]): void;
    warn(...args: any[]): void;
    error(...args: any[]): void;
}

/** Prefix every line with a tag, delegating to the process console. */
export function createLogger(tag: string): Logger {
    const prefix = `[${tag}]`;
    return {
        log: (...a) => console.log(new Date().toISOString(), prefix, ...a),
        warn: (...a) => console.warn(new Date().toISOString(), prefix, ...a),
        error: (...a) => console.error(new Date().toISOString(), prefix, ...a),
    };
}
