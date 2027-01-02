import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { chartOutputNames } from '../dist/utils/rnc-converter.js';
import { forEachLine } from '../dist/utils/line-reader.js';
import { setCpuBudget } from '../dist/utils/concurrency.js';
import {
  EXPORT_ERROR_FILE_BASENAME,
  exportS57CellsToGeoJSON,
  getConversionProgress
} from '../dist/utils/s57-converter.js';
import {
  PoolAbortedError,
  TaskFailedError,
  withWorkerPool,
  workerExitMessage
} from '../dist/utils/worker-pool.js';

describe('forEachLine', () => {
  it('keeps multi-byte characters whole across read boundaries', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-charts-lines-'));
    try {
      const lines = ['Ålesund havn', 'Göteborg — Älvsborg', '', 'plain', 'Łeba 港'];
      const file = path.join(tmp, 'lines.ndjson');
      fs.writeFileSync(file, lines.join('\n'));
      // Every chunk size, so a boundary lands inside every character.
      for (let chunk = 1; chunk <= 12; chunk++) {
        const read: string[] = [];
        forEachLine(file, (line) => read.push(line), chunk);
        assert.deepStrictEqual(
          read,
          lines.filter((l) => l !== ''),
          `chunk size ${String(chunk)}`
        );
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('chartOutputNames', () => {
  it('keeps unique names and numbers repeated ones', () => {
    assert.deepStrictEqual(
      chartOutputNames([
        path.join('a', 'Med01.kap'),
        path.join('b', 'Med01.kap'),
        path.join('c', 'med01.KAP'),
        path.join('a', 'Med02.kap')
      ]),
      ['Med01.mbtiles', 'Med01-2.mbtiles', 'med01-3.mbtiles', 'Med02.mbtiles']
    );
  });
});

/** The pid of the one running worker, or '' before it has started. */
function workerPid(): string {
  return fs.readFileSync(`/proc/self/task/${process.pid}/children`, 'utf8').trim();
}

describe('WorkerPool', () => {
  it('fails a task whose event consumer throws, without crashing, and keeps working', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-charts-pool-'));
    try {
      const shard = path.join(tmp, 'shard.ndjson');
      const feature = {
        type: 'Feature',
        properties: {},
        geometry: { type: 'Point', coordinates: [0.001, 0.001] }
      };
      fs.writeFileSync(shard, `0\t${JSON.stringify(feature)}\n`);
      const task = {
        op: 'tile-shard' as const,
        shard: {
          files: [shard],
          groups: [{ layer: 'X', minzoom: 2, maxzoom: 3 }],
          z: 2,
          x: 2,
          y: 1,
          extent: 4096,
          buffer: 64,
          gzip: false
        }
      };
      await withWorkerPool(1, undefined, async (pool) => {
        await assert.rejects(
          pool.run(task, {
            onEvent: () => {
              throw new Error('disk full');
            }
          }),
          /disk full/
        );
        const ok = await pool.run(task);
        assert.ok(ok.tiles > 0);
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs tasks on workers with a heap limit', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-charts-pool-'));
    try {
      const shard = path.join(tmp, 'shard.ndjson');
      const feature = {
        type: 'Feature',
        properties: {},
        geometry: { type: 'Point', coordinates: [0.001, 0.001] }
      };
      fs.writeFileSync(shard, `0\t${JSON.stringify(feature)}\n`);
      await withWorkerPool({ workers: 1, heapMb: 256 }, undefined, async (pool) => {
        const done = await pool.run({
          op: 'tile-shard',
          shard: {
            files: [shard],
            groups: [{ layer: 'X', minzoom: 2, maxzoom: 3 }],
            z: 2,
            x: 2,
            y: 1,
            extent: 4096,
            buffer: 64,
            gzip: false
          }
        });
        assert.ok(done.tiles > 0);
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it(
    'offers its workers to the Linux OOM killer',
    { skip: process.platform !== 'linux' },
    async () => {
      await withWorkerPool(1, undefined, async (pool) => {
        await pool
          .run({
            op: 'gdal-translate',
            source: { path: path.join(os.tmpdir(), 'no-such-chart.kap') },
            dst: path.join(os.tmpdir(), 'no-such-chart.mbtiles'),
            args: ['-of', 'MBTiles']
          })
          .catch(() => undefined);
        const score = fs.readFileSync(`/proc/${workerPid()}/oom_score_adj`, 'utf8');
        assert.strictEqual(score.trim(), '1000');
      });
    }
  );

  for (const { kills, title } of [
    { kills: 1, title: 'reads the ENC cell of a killed worker again' },
    { kills: 2, title: 'drops an ENC cell whose worker is killed twice' }
  ]) {
    it(title, { skip: process.platform !== 'linux', timeout: 30_000 }, async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-charts-pool-'));
      try {
        fs.writeFileSync(path.join(tmp, 'US5TEST1.000'), '');
        const out = path.join(tmp, 'out');
        fs.mkdirSync(out);
        // A layer the worker finished, and another cell's.
        fs.writeFileSync(path.join(out, 'DEPARE__US5TEST1.geojson'), '{}');
        fs.writeFileSync(path.join(out, 'DEPARE__US5TEST2.geojson'), '{}');
        const exported = exportS57CellsToGeoJSON(tmp, out, 'killed-worker', undefined, 'wasm');
        let killed = '';
        for (let n = 0; n < kills; n++) {
          let pid = '';
          while (pid === '' || pid === killed) {
            await setTimeout(1);
            pid = workerPid();
          }
          killed = pid;
          process.kill(Number(killed), 'SIGKILL');
        }
        await exported;
        const log = getConversionProgress('killed-worker')?.log.join('\n') ?? '';
        assert.match(log, /Reading US5TEST1 again/);
        assert.strictEqual(log.match(/could not read US5TEST1: .*SIGKILL/g)?.length, kills);
        assert.deepStrictEqual(
          fs.readdirSync(out).filter((f) => f.endsWith('.geojson')),
          ['DEPARE__US5TEST2.geojson']
        );
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  }

  it(
    'keeps why one ENC cell is unreadable when it reads another again',
    { skip: process.platform !== 'linux', timeout: 30_000 },
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-charts-pool-'));
      setCpuBudget('single-core');
      try {
        fs.writeFileSync(path.join(tmp, 'US5TEST1.000'), '');
        fs.writeFileSync(path.join(tmp, 'US5TEST2.000'), '');
        const out = path.join(tmp, 'out');
        const exported = exportS57CellsToGeoJSON(tmp, out, 'two-cells', undefined, 'wasm');
        while (workerPid() === '') {
          await setTimeout(1);
        }
        process.kill(Number(workerPid()), 'SIGKILL');
        await exported;
        const errors = fs.readFileSync(path.join(out, EXPORT_ERROR_FILE_BASENAME), 'utf8');
        assert.match(errors, /^US5TEST1: /m);
        assert.match(errors, /^US5TEST2: /m);
      } finally {
        setCpuBudget(undefined);
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  );

  it('kills a worker mid-task when the pool is aborted', async () => {
    const controller = new AbortController();
    await withWorkerPool(1, controller.signal, async (pool) => {
      const running = pool.run({
        op: 'gdal-translate',
        source: { path: path.join(os.tmpdir(), 'no-such-chart.kap') },
        dst: path.join(os.tmpdir(), 'no-such-chart.mbtiles'),
        args: ['-of', 'MBTiles']
      });
      controller.abort();
      await assert.rejects(running, (err: unknown) => err instanceof PoolAbortedError);
    });
  });

  it('names the heap limit of a worker that reached it', () => {
    // V8's native stack trace comes after the reason, so the reason is
    // spotted as stderr arrives rather than read from its last line.
    assert.strictEqual(
      workerExitMessage(null, 'SIGTRAP', ' 7: 0xe8d35e _start [node]', 768, true),
      'Conversion worker stopped at its 768 MB heap limit (exited with signal SIGTRAP)'
    );
    assert.strictEqual(
      workerExitMessage(1, null, 'Worker terminated due to reaching memory limit', undefined, true),
      'Conversion worker stopped at its heap limit (exited with code 1)'
    );
    assert.strictEqual(
      workerExitMessage(1, null, 'first\nRangeError: bad tile\n', 768, false),
      'Conversion worker exited with code 1: RangeError: bad tile'
    );
    assert.strictEqual(
      workerExitMessage(null, 'SIGKILL', '', 768, false),
      'Conversion worker exited with signal SIGKILL (probably out of memory)'
    );
  });

  it('reports a failed task as a TaskFailedError', async () => {
    await withWorkerPool(1, undefined, async (pool) => {
      await assert.rejects(
        pool.run({
          op: 'gdal-translate',
          source: { path: path.join(os.tmpdir(), 'no-such-chart.kap') },
          dst: path.join(os.tmpdir(), 'no-such-chart.mbtiles'),
          args: ['-of', 'MBTiles']
        }),
        (err: unknown) => err instanceof TaskFailedError
      );
    });
  });
});
