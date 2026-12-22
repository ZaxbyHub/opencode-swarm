/** Per-instance ownership of the single OTLP exporter and SQLite sink slots. */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	disposeObservabilityEventSink,
	registerObservabilityEventSink,
	resetObservabilityEventSinkForTesting,
} from '../../../src/db/observability-event-store.js';
import {
	disposeOtlpExporter,
	flushOtlpExporterForTesting,
	isOtlpExporterActive,
	OTLP_EXPORT_SPOOL_DIR,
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
