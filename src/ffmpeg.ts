import { spawn } from 'child_process';

/** Path to the ffmpeg executable used for snapshot decode/resize. Set from
 * the service config at startup; `FFMPEG_PATH` or `ffmpeg` on PATH otherwise. */
let ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';

export function setFfmpegPath(path: string | undefined) {
    if (path) ffmpegPath = path;
}

export function getFfmpegPath(): string {
    return ffmpegPath;
}

/** Resize a JPEG with ffmpeg's scaler. Missing dimensions keep aspect ratio. */
export function ffmpegResizeJpeg(
    jpeg: Buffer,
    width: number | undefined,
    height: number | undefined,
    timeoutMs = 5000,
): Promise<Buffer> {
    if (!width && !height) return Promise.resolve(jpeg);
    const w = width && Number.isFinite(width) && width > 0 ? Math.round(width) : -2;
    const h = height && Number.isFinite(height) && height > 0 ? Math.round(height) : -2;
    return runFfmpeg([
        '-hide_banner', '-loglevel', 'error',
        '-f', 'mjpeg', '-i', 'pipe:0',
        '-frames:v', '1', '-vf', `scale=${w}:${h}`,
        '-q:v', '4', '-f', 'mjpeg', 'pipe:1',
    ], jpeg, timeoutMs);
}

/** Pull one decoded frame from an RTSP URL as a JPEG. */
export function ffmpegRtspFrame(url: string, timeoutMs = 10_000): Promise<Buffer> {
    return runFfmpeg([
        '-hide_banner', '-loglevel', 'error',
        '-rtsp_transport', 'tcp', '-i', url,
        '-frames:v', '1', '-f', 'mjpeg', 'pipe:1',
    ], undefined, timeoutMs);
}

function runFfmpeg(args: string[], input: Buffer | undefined, timeoutMs: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        let settled = false;
        // stderr is discarded, not piped: an unread pipe fills and blocks ffmpeg.
        const cp = spawn(ffmpegPath, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore'] });
        const chunks: Buffer[] = [];
        const finish = (error?: Error, out?: Buffer) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            error ? reject(error) : resolve(out!);
        };
        const timer = setTimeout(() => {
            try { cp.kill('SIGKILL'); } catch { }
            finish(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        cp.stdout!.on('data', d => chunks.push(d));
        cp.on('error', e => finish(e));
        cp.on('close', code => {
            const out = Buffer.concat(chunks);
            if (code !== 0) return finish(new Error(`ffmpeg exited ${code}`));
            if (out.length < 4 || out[0] !== 0xff || out[1] !== 0xd8) return finish(new Error(`ffmpeg produced invalid jpeg (${out.length}B)`));
            finish(undefined, out);
        });
        if (input) {
            cp.stdin!.on('error', () => { });
            cp.stdin!.end(input);
        }
    });
}
