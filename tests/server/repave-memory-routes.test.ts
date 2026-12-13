// SPDX-License-Identifier: Apache-2.0
//
// Repave customizations on ServerV1PostgresRoutes and PostgresObservationRepository:
// - GET /v1/memories paged listing + total + ordering + scope isolation
// - POST /v1/memories/batch compat alias for POST /v1/observations/batch
// - POST /v1/context formatted with # Project memory + [memory:<id> · <date>]
// - Plain-Postgres FTS OR-fallback when strict AND query returns 0 rows

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import pg from 'pg';
import { Server } from '../../src/services/server/Server.js';
import { ServerV1PostgresRoutes } from '../../src/server/routes/v1/ServerV1PostgresRoutes.js';
import {
  bootstrapServerPostgresSchema,
  createPostgresStorageRepositories,
  type PostgresPoolClient,
  type PostgresStorageRepositories,
} from '../../src/storage/postgres/index.js';
import { DisabledServerQueueManager } from '../../src/server/runtime/types.js';
import { logger } from '../../src/utils/logger.js';
import { newApiKey, createIsolatedSchema, poolForSchema, dropSchema } from '../sdk/pg-isolation.js';

const testDatabaseUrl = process.env.CLAUDE_MEM_TEST_POSTGRES_URL;

describe('Repave server memory routes and FTS fallback', () => {
  if (!testDatabaseUrl) {
    it.skip('requires CLAUDE_MEM_TEST_POSTGRES_URL', () => {});
    return;
  }

  let pool: pg.Pool;
  let client: pg.PoolClient;
  let storage: PostgresStorageRepositories;
  let schemaName: string;
  let server: Server;
  let port: number;
  let teamId: string;
  let projectId: string;
  let otherProjectId: string;
  let apiKey: string;
  let spies: ReturnType<typeof spyOn>[] = [];

  beforeEach(async () => {
    spies = (['info', 'warn', 'error', 'debug'] as const).map((level) =>
      spyOn(logger, level).mockImplementation(() => {}),
    );
    schemaName = await createIsolatedSchema(testDatabaseUrl!, 'cm_repave_mem');
    pool = poolForSchema(testDatabaseUrl!, schemaName);
    client = await pool.connect();
    await bootstrapServerPostgresSchema(client as unknown as PostgresPoolClient);
    storage = createPostgresStorageRepositories(client as unknown as PostgresPoolClient);

    const team = await storage.teams.create({ name: 'repave-team' });
    teamId = team.id;
    const project = await storage.projects.create({ teamId, name: 'repave-project' });
    projectId = project.id;
    const other = await storage.projects.create({ teamId, name: 'other-project' });
    otherProjectId = other.id;

    const key = newApiKey();
    apiKey = key.raw;
    await storage.auth.createApiKey({
      keyHash: key.hash,
      teamId,
      projectId,
      actorId: 'repave-test',
      scopes: ['memories:read', 'memories:write'],
    });

    server = new Server({
      getInitializationComplete: () => true,
      getMcpReady: () => true,
      onShutdown: mock(() => Promise.resolve()),
      onRestart: mock(() => Promise.resolve()),
      workerPath: '/test/worker.cjs',
      runtime: 'server-beta',
      getAiStatus: () => ({ provider: 'disabled', authMethod: 'api-key', lastInteraction: null }),
    });
    server.registerRoutes(new ServerV1PostgresRoutes({
      pool: pool as never,
      queueManager: new DisabledServerQueueManager('disabled'),
      authMode: 'api-key',
    }));
    server.finalizeRoutes();
    await server.listen(0, '127.0.0.1');
    const address = server.getHttpServer()?.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    port = address.port;
  });

  afterEach(async () => {
    try { await server.close(); } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ERR_SERVER_NOT_RUNNING') throw error;
    }
    client.release();
    await pool.end();
    await dropSchema(testDatabaseUrl!, schemaName);
    spies.forEach((spy) => spy.mockRestore());
    mock.restore();
  });

  it('pages GET /v1/memories newest-first and oldest-first, scoped to the project', async () => {
    const first = await storage.observations.create({
      projectId, teamId, content: 'First note', metadata: { title: 'First' },
    });
    await client.query("UPDATE observations SET created_at = now() - interval '2 minutes' WHERE id = $1", [first.id]);
    const second = await storage.observations.create({
      projectId, teamId, content: 'Second note', metadata: { title: 'Second' },
    });
    await client.query("UPDATE observations SET created_at = now() - interval '1 minute' WHERE id = $1", [second.id]);
    const third = await storage.observations.create({
      projectId, teamId, content: 'Third note', metadata: { title: 'Third' },
    });
    await storage.observations.create({
      projectId: otherProjectId, teamId, content: 'Other project note',
    });

    const page1 = await fetch(`http://127.0.0.1:${port}/v1/memories?projectId=${projectId}&limit=2&offset=0&order=created_desc`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(page1.status).toBe(200);
    const json1 = await page1.json() as { observations: Array<{ id: string }>; total: number };
    expect(json1.total).toBe(3);
    expect(json1.observations.map(o => o.id)).toEqual([third.id, second.id]);

    const page2 = await fetch(`http://127.0.0.1:${port}/v1/memories?projectId=${projectId}&limit=2&offset=2&order=created_desc`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(page2.status).toBe(200);
    const json2 = await page2.json() as { observations: Array<{ id: string }>; total: number };
    expect(json2.total).toBe(3);
    expect(json2.observations.map(o => o.id)).toEqual([first.id]);

    const asc = await fetch(`http://127.0.0.1:${port}/v1/memories?projectId=${projectId}&order=created_asc`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(asc.status).toBe(200);
    const jsonAsc = await asc.json() as { observations: Array<{ id: string }> };
    expect(jsonAsc.observations.map(o => o.id)).toEqual([first.id, second.id, third.id]);

    const forbidden = await fetch(`http://127.0.0.1:${port}/v1/memories?projectId=${otherProjectId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(forbidden.status).toBe(403);

    const badLimit = await fetch(`http://127.0.0.1:${port}/v1/memories?projectId=${projectId}&limit=1.5`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(badLimit.status).toBe(400);
  });

  it('serves POST /v1/memories/batch as a compat alias for POST /v1/observations/batch', async () => {
    const obs = await storage.observations.create({ projectId, teamId, content: 'Batch item' });
    const res = await fetch(`http://127.0.0.1:${port}/v1/memories/batch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, ids: [obs.id] }),
    });
    expect(res.status).toBe(200);
    const json = await res.json() as { observations: Array<{ id: string; content: string }> };
    expect(json.observations).toHaveLength(1);
    expect(json.observations[0]?.id).toBe(obs.id);
  });

  it('formats POST /v1/context with memory ids and headers in both recency and ranked modes', async () => {
    const obs = await storage.observations.create({
      projectId, teamId, content: 'Auth uses OIDC\nTokens expire in 15m.', metadata: { title: 'Auth uses OIDC' },
    });
    const recency = await fetch(`http://127.0.0.1:${port}/v1/context`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId }),
    });
    expect(recency.status).toBe(200);
    const recencyJson = await recency.json() as { context: string };
    expect(recencyJson.context).toStartWith('# Project memory: 1 memories, newest first\n\n');
    expect(recencyJson.context).toContain(`[memory:${obs.id} · `);
    expect(recencyJson.context).toContain('] Auth uses OIDC\nTokens expire in 15m.');

    const ranked = await fetch(`http://127.0.0.1:${port}/v1/context`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, query: 'OIDC' }),
    });
    expect(ranked.status).toBe(200);
    const rankedJson = await ranked.json() as { context: string };
    expect(rankedJson.context).toStartWith('# Project memory: 1 memories\n\n');
    expect(rankedJson.context).not.toContain('newest first');
  });

  it('falls back to OR-joined FTS on plain Postgres when a verbose multi-word query has an off-vocabulary term', async () => {
    const obs = await storage.observations.create({
      projectId, teamId, content: 'Student application prototype layout',
    });
    const res = await fetch(`http://127.0.0.1:${port}/v1/search`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, query: 'Student application nonexistentword' }),
    });
    expect(res.status).toBe(200);
    const json = await res.json() as { observations: Array<{ id: string }> };
    expect(json.observations.map(o => o.id)).toEqual([obs.id]);
  });
});
