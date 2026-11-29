// Generated dashboard deployment copy. See README.md in this directory.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function task(body) {
    if (!body || typeof body !== "object" || Array.isArray(body))
        throw new Error("invalid-task");
    const value = body;
    const keys = Object.keys(value);
    if (value.version !== 1 || keys.length !== 2)
        throw new Error("invalid-task");
    if (typeof value.jobId === "string" && uuid.test(value.jobId))
        return { version: 1, jobId: value.jobId };
    if ("recoverAfter" in value && (value.recoverAfter === null || typeof value.recoverAfter === "string" && uuid.test(value.recoverAfter))) {
        return { version: 1, recoverAfter: value.recoverAfter };
    }
    throw new Error("invalid-task");
}
function enabled(env) {
    if (env.DELIVERY_ENABLED !== "true" || env.PUBLISH_SECRET?.length < 32 || env.EXECUTION_SECRET?.length < 32 ||
        !env.PUBLISH_SECRET || !env.EXECUTION_SECRET || env.PUBLISH_SECRET === env.EXECUTION_SECRET ||
        !/^https:\/\/[^/]+$/.test(env.WEBSITE_BASE_URL))
        throw new Error("worker-disabled");
}
async function authorized(header, secret) {
    if (!header || header.length > 512)
        return false;
    const bytes = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", bytes.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    const signature = await crypto.subtle.sign("HMAC", key, bytes.encode(`Bearer ${secret}`));
    return crypto.subtle.verify("HMAC", key, signature, bytes.encode(header));
}
async function call(env, operation, body) {
    const headers = {
        authorization: `Bearer ${env.EXECUTION_SECRET}`, "content-type": "application/json",
    };
    if (env.VERCEL_AUTOMATION_BYPASS_SECRET) {
        headers["x-vercel-protection-bypass"] = env.VERCEL_AUTOMATION_BYPASS_SECRET;
    }
    const response = await fetch(`${env.WEBSITE_BASE_URL}/api/telegram/${operation}`, {
        method: "POST", headers,
        // Workers support manual/follow only; reject 3xx below without forwarding credentials.
        body: JSON.stringify(body), signal: AbortSignal.timeout(20000), redirect: "manual",
    });
    console.info("[telegram-website-worker] callback", { operation, status: response.status, jobId: body.jobId ?? null });
    if (!response.ok)
        throw new Error("processing-unavailable");
    return await response.json();
}
const worker = {
    async fetch(request, env) {
        const reply = (status) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
        try {
            enabled(env);
            if (request.method !== "POST" || new URL(request.url).pathname !== "/publish")
                return reply(405);
            if (!await authorized(request.headers.get("authorization"), env.PUBLISH_SECRET))
                return reply(401);
            // Bound allocation even for chunked bodies without Content-Length.
            const reader = request.body?.getReader();
            if (!reader)
                return reply(400);
            const chunks = [];
            let length = 0;
            try {
                while (true) {
                    const next = await reader.read();
                    if (next.done)
                        break;
                    length += next.value.byteLength;
                    if (length > 1024) {
                        await reader.cancel();
                        return reply(413);
                    }
                    chunks.push(next.value);
                }
            }
            finally {
                reader.releaseLock();
            }
            const buffer = new Uint8Array(length);
            let offset = 0;
            for (const chunk of chunks) {
                buffer.set(chunk, offset);
                offset += chunk.length;
            }
            const value = JSON.parse(new TextDecoder().decode(buffer));
            if (!value || typeof value !== "object" || Array.isArray(value))
                return reply(400);
            const { delaySeconds = 0, ...rest } = value;
            const parsed = task(rest);
            if (!("jobId" in parsed) || typeof delaySeconds !== "number" || !Number.isInteger(delaySeconds) || delaySeconds < 0 || delaySeconds > 43200)
                return reply(400);
            await env.DELIVERY_QUEUE.send(parsed, { delaySeconds });
            return reply(202);
        }
        catch {
            return reply(503);
        }
    },
    async queue(batch, env) {
        for (const message of batch.messages) {
            try {
                enabled(env);
                const parsed = task(message.body);
                if ("jobId" in parsed) {
                    const result = await call(env, "process", { jobId: parsed.jobId });
                    if (result.pending === false)
                        message.ack();
                    else if (result.pending === true && typeof result.retryAfterSeconds === "number" && Number.isFinite(result.retryAfterSeconds)) {
                        // Republish before acknowledgement: unfinished work does not consume
                        // the transport failure retry budget during normal delivery waits.
                        await env.DELIVERY_QUEUE.send(parsed, { delaySeconds: Math.max(1, Math.min(43200, Math.ceil(result.retryAfterSeconds))) });
                        message.ack();
                    }
                    else
                        throw new Error("invalid-processing-response");
                }
                else {
                    const result = await call(env, "recover", { after: parsed.recoverAfter });
                    if (result.nextCursor !== null) {
                        if (typeof result.nextCursor !== "string" || !uuid.test(result.nextCursor))
                            throw new Error("invalid-recovery-response");
                        await env.DELIVERY_QUEUE.send({ version: 1, recoverAfter: result.nextCursor });
                    }
                    message.ack();
                }
            }
            catch {
                message.retry({ delaySeconds: 60 });
            }
        }
    },
    async scheduled(_event, env) {
        enabled(env);
        await env.DELIVERY_QUEUE.send({ version: 1, recoverAfter: null });
    },
};
export default worker;
