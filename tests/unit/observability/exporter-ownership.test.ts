/** Per-instance ownership of the single OTLP exporter and SQLite sink slots. */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	disposeObservabilityEventSink,
	registerObservabilityEventSink,
	resetObservabilityEventSinkForTesting,
} from '../../../src/db/observability-event-store.js';
import { closeProjectDb, getProjectDb } from '../../../src/db/project-db.js';
import {
	disposeOtlpExporter,
	flushOtlpExporterForTesting,
	isOtlpExporterActive,
	OTLP_EXPORT_SPOOL_DIR,
	_internals as otlp,
	readOtlpExporterHealth,
	registerOtlpExporter,
	resetOtlpExporterForTesting,
} from '../../../src/observability/otlp-exporter.js';
import {
	_internals,
	emit,
	initTelemetry,
	resetTelemetryForTesting,
} from '../../../src/telemetry.js';
import {
	freshProjectDir,
	startStubCollector,
	testExportConfig,
} from './otlp-fixtures.js';

const DEAD = 'http://127.0.0.1:9';

function spool(dir: string): string[] {
	const file = join(dir, OTLP_EXPORT_SPOOL_DIR, 'spool.jsonl');
	if (!existsSync(file)) return [];
	return readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

function emitDelegation(): void {
	emit('delegation_begin' as never, { sessionId: 's' } as never);
}

afterEach(() => {
	resetOtlpExporterForTesting();
	resetObservabilityEventSinkForTesting();
	resetTelemetryForTesting();
});

describe('per-directory counter cache', () => {
	test('is bounded and evicts the least recently bound directory', () => {
		const config = testExportConfig(DEAD);
		const bind = (dir: string) => registerOtlpExporter(dir, config, 'a');
		const first = freshProjectDir();
		const second = freshProjectDir();
		bind(first);
		bind(second);
		const [firstKey, secondKey] = otlp.latestStateKeys();
		for (let i = 0; i < 62; i++) bind(freshProjectDir());
		bind(first);
		bind(freshProjectDir());
		const keys = otlp.latestStateKeys();
		expect(keys).toHaveLength(64);
		expect(keys).toContain(firstKey);
		expect(keys).not.toContain(secondKey);
	});
});

describe('disposeOtlpExporter ownership', () => {
	test('the last owner releases the listener, the timer and persists counters', () => {
		const dir = freshProjectDir();
		initTelemetry(dir, 'a');
		const before = _internals.listenerCount();
		const cleared = spyOn(globalThis, 'clearInterval');
		try {
			registerOtlpExporter(dir, testExportConfig(DEAD), 'a');
			emitDelegation();
			expect(_internals.listenerCount()).toBe(before + 1);
			disposeOtlpExporter('a');
			expect(isOtlpExporterActive()).toBe(false);
			expect(_internals.listenerCount()).toBe(before);
			expect(cleared).toHaveBeenCalledTimes(1);
			expect(readOtlpExporterHealth(dir)?.accepted).toBe(1);
		} finally {
			cleared.mockRestore();
		}
	});

	test('a same-root peer keeps exporting after the newer instance disposes', () => {
		const dir = freshProjectDir();
		initTelemetry(dir, 'a');
		registerOtlpExporter(dir, testExportConfig(DEAD), 'a');
		registerOtlpExporter(dir, testExportConfig(DEAD), 'b');
		disposeOtlpExporter('b');
		emitDelegation();
		expect(isOtlpExporterActive()).toBe(true);
		expect(spool(dir)).toHaveLength(1);
	});

	test('disposing the older instance leaves the slot holder alone', () => {
		const dir = freshProjectDir();
		registerOtlpExporter(dir, testExportConfig(DEAD), 'a');
		registerOtlpExporter(dir, testExportConfig(DEAD), 'b');
		disposeOtlpExporter('a');
		expect(isOtlpExporterActive()).toBe(true);
		disposeOtlpExporter('b');
		expect(isOtlpExporterActive()).toBe(false);
	});

	test('another project gets its exporter back', () => {
		const dirA = freshProjectDir();
		const dirB = freshProjectDir();
		initTelemetry(dirA, 'a');
		registerOtlpExporter(dirA, testExportConfig(DEAD), 'a');
		registerOtlpExporter(dirB, testExportConfig(DEAD), 'b');
		disposeOtlpExporter('b');
		emitDelegation();
		expect(spool(dirA)).toHaveLength(1);
		expect(spool(dirB)).toHaveLength(0);
	});

	test('an instance with export off does not tear down a live peer', () => {
		const dir = freshProjectDir();
		registerOtlpExporter(dir, testExportConfig(DEAD), 'a');
		registerOtlpExporter(dir, testExportConfig(DEAD, { enabled: false }), 'b');
		expect(isOtlpExporterActive()).toBe(true);
	});

	test('dispose during an in-flight flush still removes the accepted batch', async () => {
		const stub = await startStubCollector({ delayMs: 200 });
		try {
			const dir = freshProjectDir();
			initTelemetry(dir, 'a');
			registerOtlpExporter(dir, testExportConfig(stub.url), 'a');
			emitDelegation();
			const flush = flushOtlpExporterForTesting(dir);
			while (stub.requests.length === 0) await Bun.sleep(5);
			disposeOtlpExporter('a');
			await flush;
			expect(spool(dir)).toHaveLength(0);
			expect(readOtlpExporterHealth(dir)?.exported).toBe(1);
		} finally {
			await stub.close();
		}
	}, 20_000);

	test("a re-bind mid-flush never ships the new project's spool to the old collector", async () => {
		const first = await startStubCollector({ delayMs: 200 });
		const second = await startStubCollector();
		try {
			const dirA = freshProjectDir();
			const dirB = freshProjectDir();
			initTelemetry(dirA, 'a');
			registerOtlpExporter(dirA, testExportConfig(first.url), 'a');
			emitDelegation();
			const flush = flushOtlpExporterForTesting(dirA);
			while (first.requests.length === 0) await Bun.sleep(5);
			registerOtlpExporter(dirB, testExportConfig(second.url), 'b');
			emitDelegation();
			await flush;
			expect(first.requests).toHaveLength(1);
			expect(spool(dirB)).toHaveLength(1);
		} finally {
			await first.close();
			await second.close();
		}
	}, 20_000);
});

describe('a flush cycle whose registration ends mid-request', () => {
	const stateOf = (dir: string) =>
		JSON.parse(
			readFileSync(join(dir, OTLP_EXPORT_SPOOL_DIR, 'state.json'), 'utf8'),
		);

	test('stops retrying and leaves the batch and counters alone', async () => {
		const stub = await startStubCollector({ delayMs: 200 });
		stub.respond(503);
		try {
			const dir = freshProjectDir();
			initTelemetry(dir, 'a');
			registerOtlpExporter(dir, testExportConfig(stub.url), 'a');
			emitDelegation();
			const flush = flushOtlpExporterForTesting(dir);
			while (stub.requests.length === 0) await Bun.sleep(5);
			disposeOtlpExporter('a');
			await flush;
			expect(stub.requests).toHaveLength(1);
			expect(spool(dir)).toHaveLength(1);
			expect(stateOf(dir).retried).toBe(0);
			expect(stateOf(dir).consecutiveFailures).toBe(0);
		} finally {
			await stub.close();
		}
	}, 20_000);

	test('does not count a failure when disposed during the last retry', async () => {
		const stub = await startStubCollector({ delayMs: 200 });
		stub.respond(503);
		try {
			const dir = freshProjectDir();
			initTelemetry(dir, 'a');
			const config = testExportConfig(stub.url, { maxRetries: 0 });
			registerOtlpExporter(dir, config, 'a');
			emitDelegation();
			const flush = flushOtlpExporterForTesting(dir);
			while (stub.requests.length === 0) await Bun.sleep(5);
			disposeOtlpExporter('a');
			await flush;
			expect(stateOf(dir).consecutiveFailures).toBe(0);
			expect(stateOf(dir).dropped.flush_failed).toBeUndefined();
		} finally {
			await stub.close();
		}
	}, 20_000);

	test('ships no further batch after dispose', async () => {
		const stub = await startStubCollector({ delayMs: 200 });
		try {
			const dir = freshProjectDir();
			initTelemetry(dir, 'a');
			const config = testExportConfig(stub.url, { batchSize: 1 });
			registerOtlpExporter(dir, config, 'a');
			emitDelegation();
			emitDelegation();
			const flush = flushOtlpExporterForTesting(dir);
			while (stub.requests.length === 0) await Bun.sleep(5);
			disposeOtlpExporter('a');
			await flush;
			expect(stub.requests).toHaveLength(1);
			expect(spool(dir)).toHaveLength(1);
		} finally {
			await stub.close();
		}
	}, 20_000);

	test('never overwrites the counters of a newer binding of the directory', async () => {
		const stub = await startStubCollector({ delayMs: 200 });
		try {
			const dir = freshProjectDir();
			initTelemetry(dir, 'a');
			registerOtlpExporter(dir, testExportConfig(stub.url), 'a');
			emitDelegation();
			const flush = flushOtlpExporterForTesting(dir);
			while (stub.requests.length === 0) await Bun.sleep(5);
			registerOtlpExporter(dir, testExportConfig(DEAD), 'b');
			emitDelegation();
			disposeOtlpExporter('b');
			disposeOtlpExporter('a');
			const accepted = stateOf(dir).accepted;
			await flush;
			expect(stateOf(dir).accepted).toBe(accepted);
		} finally {
			await stub.close();
		}
	}, 20_000);

	test('books partial rejections against its own project', async () => {
		const first = await startStubCollector({ delayMs: 200 });
		first.respond(200, {}, '{"partialSuccess":{"rejectedSpans":7}}');
		try {
			const dirA = freshProjectDir();
			const dirB = freshProjectDir();
			initTelemetry(dirA, 'a');
			registerOtlpExporter(dirA, testExportConfig(first.url), 'a');
			emitDelegation();
			const flush = flushOtlpExporterForTesting(dirA);
			while (first.requests.length === 0) await Bun.sleep(5);
			registerOtlpExporter(dirB, testExportConfig(DEAD), 'b');
			await flush;
			expect(readOtlpExporterHealth(dirB)?.dropped.partial_rejected).toBe(
				undefined,
			);
			expect(stateOf(dirA).dropped.partial_rejected).toBe(7);
		} finally {
			await first.close();
		}
	}, 20_000);
});

describe('ownership edge cases', () => {
	test('counters of an accepted batch survive a same-directory re-bind', async () => {
		const stub = await startStubCollector({ delayMs: 200 });
		try {
			const dir = freshProjectDir();
			initTelemetry(dir, 'a');
			registerOtlpExporter(dir, testExportConfig(stub.url), 'a');
			emitDelegation();
			const flush = flushOtlpExporterForTesting(dir);
			while (stub.requests.length === 0) await Bun.sleep(5);
			registerOtlpExporter(dir, testExportConfig(DEAD), 'b');
			await flush;
			expect(readOtlpExporterHealth(dir)?.exported).toBe(1);
		} finally {
			await stub.close();
		}
	}, 20_000);

	test('disposing a non-holder does not rebind the slot', () => {
		const dir = freshProjectDir();
		registerOtlpExporter(dir, testExportConfig(DEAD), 'a');
		registerOtlpExporter(dir, testExportConfig(DEAD), 'b');
		const cleared = spyOn(globalThis, 'clearInterval');
		try {
			disposeOtlpExporter('a');
			expect(cleared).not.toHaveBeenCalled();
		} finally {
			cleared.mockRestore();
		}
	});

	test('re-registration moves an owner to the front of the handover order', () => {
		const [a, b, c] = [freshProjectDir(), freshProjectDir(), freshProjectDir()];
		initTelemetry(a, 'a');
		registerOtlpExporter(a, testExportConfig(DEAD), 'a');
		registerOtlpExporter(b, testExportConfig(DEAD), 'b');
		registerOtlpExporter(a, testExportConfig(DEAD), 'a');
		registerOtlpExporter(c, testExportConfig(DEAD), 'c');
		disposeOtlpExporter('c');
		emitDelegation();
		expect(spool(a)).toHaveLength(1);
		expect(spool(b)).toHaveLength(0);
	});

	test('a re-bind persists the outgoing counters', () => {
		const dir = freshProjectDir();
		initTelemetry(dir, 'a');
		registerOtlpExporter(dir, testExportConfig(DEAD), 'a');
		emitDelegation();
		registerOtlpExporter(freshProjectDir(), testExportConfig(DEAD), 'b');
		expect(readOtlpExporterHealth(dir)?.accepted).toBe(1);
	});

	test('a non-holder dispose leaves an untokened sink bound', () => {
		const before = _internals.listenerCount();
		registerObservabilityEventSink(freshProjectDir());
		disposeObservabilityEventSink('nobody');
		expect(_internals.listenerCount()).toBe(before + 1);
	});

	test('releasing the sink commits the pending events of its project', () => {
		const dir = freshProjectDir();
		initTelemetry(dir, 'a');
		registerObservabilityEventSink(dir, 'a');
		emitDelegation();
		disposeObservabilityEventSink('a');
		closeProjectDb(dir);
		const db = getProjectDb(dir);
		const row = db
			.query('SELECT COUNT(*) AS n FROM observability_event')
			.get() as { n: number };
		closeProjectDb(dir);
		expect(row.n).toBe(1);
	});
});

describe('disposeObservabilityEventSink', () => {
	test('removes the listener only when the last owner leaves', () => {
		const dirA = freshProjectDir();
		const dirB = freshProjectDir();
		const before = _internals.listenerCount();
		registerObservabilityEventSink(dirA, 'a');
		registerObservabilityEventSink(dirB, 'b');
		disposeObservabilityEventSink('b');
		expect(_internals.listenerCount()).toBe(before + 1);
		disposeObservabilityEventSink('a');
		expect(_internals.listenerCount()).toBe(before);
	});
});
