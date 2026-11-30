import http from "node:http";

/**
 * Sends a chunked body (no content-length) in 64 KiB chunks until the server answers or `max` bytes are sent.
 * The hub cancels the read at the limit and answers with `connection: close`. The client write can then fail
 * (EPIPE or ECONNRESET) before the parser reads the 413. That is a close by the hub, not an error of the test:
 * the result is `{ status: 0, closed: true }`. A hub that never stops the read never resets the connection.
 */
export function chunkedUpload(
    url: string,
    headers: Record<string, string>,
    max: number,
): Promise<{ status: number; closed: boolean; sent: number }> {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        let sent = 0;
        let done = false;
        const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: "PUT", headers: { ...headers, "transfer-encoding": "chunked" } }, (res) => {
            done = true;
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode ?? 0, closed: false, sent }));
        });
        req.on("error", (e: NodeJS.ErrnoException) => {
            if (done) return;
            if (e.code === "EPIPE" || e.code === "ECONNRESET") {
                done = true;
                resolve({ status: 0, closed: true, sent });
                return;
            }
            reject(e);
        });
        const chunk = Buffer.alloc(65536, 0x61);
        const pump = () => {
            while (!done && sent < max) {
                sent += chunk.length;
                if (!req.write(chunk)) return void req.once("drain", pump);
            }
            if (!done) req.end();
        };
        pump();
    });
}
