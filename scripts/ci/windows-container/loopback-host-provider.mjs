import { once } from 'node:events';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PROVIDER = 'swarmfixture';
const MODEL = 'fixture';
export const RESPONSE = 'loopback-probe-accepted';

// Diagnostic only: stub the external model's wire protocol, not the CLI,
// its standalone server, its plugin loader, or the session event stream.
export async function startLoopbackProvider(project, prompt) {
	let accepted = 0;
	let promptRequests = 0;
	const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
		if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
			res.writeHead(404).end();
			return;
		}
		try {
			const chunks = [];
			let bytes = 0;
			for await (const chunk of req) {
				bytes += chunk.length;
				if (bytes > 1024 * 1024) { res.writeHead(413).end(); return; }
				chunks.push(chunk);
			}
			const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			if (body.model !== MODEL || body.stream !== true || !Array.isArray(body.messages)) {
				res.writeHead(400).end();
				return;
			}
			// OpenCode wraps user text and can reuse it for title generation.
			// The caller separately requires the token on the real CLI's stdout.
			const containsPrompt = (text) => typeof text === 'string' && text.includes(prompt);
			const isPrompt = body.messages.some(({ role, content }) => role === 'user' && (
				containsPrompt(content) || (Array.isArray(content) && content.some((part) => containsPrompt(part.text)))
			));
			const part = (delta, finish_reason) => ({
				id: 'chatcmpl-ci', object: 'chat.completion.chunk', created: 1, model: MODEL,
				choices: [{ index: 0, delta, finish_reason }],
			});
			const text = isPrompt ? RESPONSE : 'smoke';
			const frames = [part({ role: 'assistant', content: text }, null), part({}, 'stop')];
			accepted++;
			if (isPrompt) promptRequests++;
			res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
				frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n',
			);
		} catch {
			if (!res.headersSent) res.writeHead(400).end();
			else res.destroy();
		}
	});
	const close = () => new Promise((resolve) => {
		server.close(resolve);
		server.closeAllConnections();
	});
	try {
		const ready = once(server, 'listening');
		server.listen(0, '127.0.0.1');
		await ready;
		writeFileSync(join(project, 'opencode.json'), JSON.stringify({
			model: `${PROVIDER}/${MODEL}`,
			update: 'disable',
			providers: { [PROVIDER]: {
				name: 'Local diagnostic',
				package: '@opencode/ai/providers/openai-compatible',
				settings: { apiKey: 'not-a-credential', baseURL: `http://127.0.0.1:${server.address().port}/v1` },
				models: { [MODEL]: { name: 'Fixture', limit: { context: 32768, output: 1024 } } },
			} },
		}));
	} catch (error) {
		await close();
		throw error;
	}
	return { close, counts: () => ({ accepted, promptRequests }) };
}