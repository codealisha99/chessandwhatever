import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { sleep, summarize } from "./lib/stats.mjs";
import { issueToken } from "../backend1/src/auth.ts";

const require = createRequire(import.meta.url);
const { Redis } = require("../backend1/node_modules/ioredis");
const pg = require("../backend1/node_modules/pg");
const { WebSocket } = require("../backend1/node_modules/ws");

const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:16379";
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://gambit:gambit_bench_password@127.0.0.1:15432/gambit_bench";
const SERVER_HTTP = process.env.SERVER_HTTP ?? "http://127.0.0.1:18080";
const SERVER_WS = SERVER_HTTP.replace(/^http/, "ws") + "/ws";
const SERVER_PID = process.env.SERVER_PID ? Number(process.env.SERVER_PID) : null;
const DOCKER_CONTAINER = process.env.DOCKER_CONTAINER ?? null;
const STAGES = (process.env.STAGES ?? "50,100,250,500,1000,1200").split(",").map(Number);
const PLIES_PER_GAME = Number(process.env.PLIES_PER_GAME ?? 8);
const TIME_CONTROLS = ["1+0", "3+2", "5+0", "10+0", "30+0"];

const MOVES = [
  { from: "e2", to: "e4" }, { from: "e7", to: "e5" },
  { from: "g1", to: "f3" }, { from: "b8", to: "c6" },
  { from: "f1", to: "b5" }, { from: "a7", to: "a6" },
  { from: "b5", to: "a4" }, { from: "g8", to: "f6" },
];

function sampleServerResources() {
  if (DOCKER_CONTAINER) {
    try {
      const out = execSync(
        `/Applications/Docker.app/Contents/Resources/bin/docker stats --no-stream --format "{{.CPUPerc}}|{{.MemUsage}}" ${DOCKER_CONTAINER}`,
        { encoding: "utf8", timeout: 3000 },
      ).trim();
      const [cpuStr, memStr] = out.split("|");
      const cpuPct = parseFloat(cpuStr);
      const memMatch = memStr.match(/([\d.]+)\s*(MiB|GiB|KiB)/i);
      let memMb = null;
      if (memMatch) {
        const v = parseFloat(memMatch[1]);
        const unit = memMatch[2].toLowerCase();
        memMb = unit === "gib" ? v * 1024 : unit === "kib" ? v / 1024 : v;
      }
      return { cpuPct: Number.isFinite(cpuPct) ? cpuPct : null, rssMb: memMb ? Number(memMb.toFixed(1)) : null };
    } catch {
      return { cpuPct: null, rssMb: null };
    }
  }
  if (!SERVER_PID) return { cpuPct: null, rssMb: null };
  try {
    const out = execSync(`ps -o %cpu=,rss= -p ${SERVER_PID}`, { encoding: "utf8" }).trim();
    const [cpuStr, rssKbStr] = out.split(/\s+/);
    return {
      cpuPct: Number(parseFloat(cpuStr).toFixed(1)),
      rssMb: Number((parseInt(rssKbStr, 10) / 1024).toFixed(1)),
    };
  } catch {
    return { cpuPct: null, rssMb: null };
  }
}

async function sampleRedisStats(redis) {
  try {
    const [memInfo, statsInfo] = await Promise.all([redis.info("memory"), redis.info("stats")]);
    const usedBytes = Number(memInfo.match(/used_memory:(\d+)/)?.[1] ?? 0);
    const opsPerSec = Number(statsInfo.match(/instantaneous_ops_per_sec:(\d+)/)?.[1] ?? 0);
    return { usedMemoryMb: Number((usedBytes / (1024 * 1024)).toFixed(2)), opsPerSec };
  } catch {
    return { usedMemoryMb: null, opsPerSec: null };
  }
}

async function provisionUsers(pool, count) {
  const users = [];
  const now = Date.now();
  const expiresAt = now + 24 * 3600_000;
  const batchSize = 200;
  for (let start = 0; start < count; start += batchSize) {
    const end = Math.min(count, start + batchSize);
    const uVals = [];
    const uParams = [];
    const sVals = [];
    const sParams = [];
    let pIdx = 1;
    let sIdx = 1;
    for (let i = start; i < end; i++) {
      const uid = randomUUID();
      const sid = randomUUID();
      const uname = `LoadU${i}_${uid.slice(0, 6)}`;
      uVals.push(`($${pIdx++},$${pIdx++},NULL,TRUE,$${pIdx++})`);
      uParams.push(uid, uname, now);
      sVals.push(`($${sIdx++},$${sIdx++},$${sIdx++},$${sIdx++})`);
      sParams.push(sid, uid, now, expiresAt);
      users.push({ id: uid, username: uname, token: issueToken(uid, sid) });
    }
    await pool.query(`INSERT INTO users (id, username, password_hash, is_guest, created_at) VALUES ${uVals.join(",")}`, uParams);
    await pool.query(`INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ${sVals.join(",")}`, sParams);
  }
  return users;
}

async function runStage(stageConnections, users, redis) {
  const targetGames = Math.floor(stageConnections / 2);
  const stageUsers = users.slice(0, targetGames * 2);

  const connectTimes = [];
  const gameInitTimes = [];
  const moveAckTimes = [];
  const moveDeliveryTimes = [];
  const cpuSamples = [];
  const memSamples = [];
  const redisMemSamples = [];
  const redisOpsSamples = [];

  let successfulConnections = 0;
  let failedConnections = 0;
  let unexpectedDisconnects = 0;
  let totalMessagesSent = 0;
  let totalMessagesReceived = 0;
  let errors = 0;
  let completedGames = 0;

  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const r = sampleServerResources();
      if (r.cpuPct !== null) cpuSamples.push(r.cpuPct);
      if (r.rssMb !== null) memSamples.push(r.rssMb);
      const rs = await sampleRedisStats(redis);
      if (rs.usedMemoryMb !== null) redisMemSamples.push(rs.usedMemoryMb);
      if (rs.opsPerSec !== null) redisOpsSamples.push(rs.opsPerSec);
      await sleep(500);
    }
  })();

  const clients = [];
  const stageStart = performance.now();

  // Connect in controlled waves of 50 so OS/HTTP sockets don't drop synthetically at client side
  const waveSize = 50;
  for (let i = 0; i < stageUsers.length; i += waveSize) {
    const wave = stageUsers.slice(i, i + waveSize);
    await Promise.all(
      wave.map(async (u) => {
        const t0 = performance.now();
        try {
          const tRes = await fetch(`${SERVER_HTTP}/api/auth/ticket`, {
            method: "POST",
            headers: { Authorization: `Bearer ${u.token}` },
          });
          if (!tRes.ok) throw new Error(`ticket HTTP ${tRes.status}`);
          const tJson = await tRes.json();
          const ticket = tJson.data.ticket;

          const ws = new WebSocket(`${SERVER_WS}?ticket=${encodeURIComponent(ticket)}`);
          const client = {
            user: u,
            ws,
            open: false,
            closingIntentionally: false,
            handlers: new Set(),
            gameId: null,
            color: null,
          };

          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("ws open timeout")), 20_000);
            ws.once("open", () => {
              clearTimeout(timer);
              client.open = true;
              resolve();
            });
            ws.once("error", (err) => {
              clearTimeout(timer);
              reject(err);
            });
            ws.once("unexpected-response", (_req, res) => {
              clearTimeout(timer);
              reject(new Error(`ws HTTP ${res.statusCode}`));
            });
          });

          ws.on("message", (raw) => {
            totalMessagesReceived++;
            const recvAt = performance.now();
            try {
              const msg = JSON.parse(raw.toString());
              if (msg.type === "error") errors++;
              for (const h of client.handlers) h(msg, recvAt);
            } catch {
              errors++;
            }
          });
          ws.on("close", () => {
            client.open = false;
            if (!client.closingIntentionally) unexpectedDisconnects++;
          });

          connectTimes.push(performance.now() - t0);
          successfulConnections++;
          clients.push(client);
        } catch {
          failedConnections++;
          errors++;
        }
      }),
    );
  }

  const peakActiveConnections = clients.filter((c) => c.open).length;

  // Pair connected clients concurrently via real matchmaking queues across all time controls
  const pairCount = Math.floor(clients.length / 2);
  const activeClients = clients.slice(0, pairCount * 2);
  const gamesById = new Map();

  const gameStartT0 = performance.now();
  const matchPromises = activeClients.map((c, idx) => {
    const tc = TIME_CONTROLS[Math.floor(idx / 2) % TIME_CONTROLS.length];
    const qAt = performance.now();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        c.handlers.delete(onMsg);
        errors++;
        resolve(false);
      }, 30_000);
      function onMsg(msg, recvAt) {
        if (msg.type === "game_state" && msg.game?.id) {
          clearTimeout(timer);
          c.handlers.delete(onMsg);
          c.gameId = msg.game.id;
          c.color = msg.game.you;
          gameInitTimes.push(recvAt - qAt);
          const entry = gamesById.get(c.gameId) ?? { id: c.gameId };
          entry[c.color] = c;
          gamesById.set(c.gameId, entry);
          resolve(true);
        }
      }
      c.handlers.add(onMsg);
      if (c.open) {
        c.ws.send(JSON.stringify({ type: "queue", tc }));
        totalMessagesSent++;
      }
    });
  });

  await Promise.all(matchPromises);
  const validGames = [...gamesById.values()].filter((g) => g.white && g.black);
  const gameplayStart = performance.now();

  // Play real concurrent chess moves across ALL active games simultaneously!
  await Promise.all(
    validGames.map(async (g) => {
      try {
        for (let ply = 0; ply < PLIES_PER_GAME; ply++) {
          const mover = ply % 2 === 0 ? g.white : g.black;
          const opp = ply % 2 === 0 ? g.black : g.white;
          if (!mover.open || !opp.open) {
            errors++;
            return;
          }
          const sendAt = performance.now();
          const waitAck = new Promise((resolve, reject) => {
            const timer = setTimeout(() => { mover.handlers.delete(h); reject(new Error("ack timeout")); }, 20_000);
            function h(msg, recvAt) {
              if (msg.type === "move" && msg.gameId === g.id && msg.ply === ply + 1) {
                clearTimeout(timer);
                mover.handlers.delete(h);
                resolve(recvAt - sendAt);
              }
            }
            mover.handlers.add(h);
          });
          const waitDeliv = new Promise((resolve, reject) => {
            const timer = setTimeout(() => { opp.handlers.delete(h); reject(new Error("deliv timeout")); }, 20_000);
            function h(msg, recvAt) {
              if (msg.type === "move" && msg.gameId === g.id && msg.ply === ply + 1) {
                clearTimeout(timer);
                opp.handlers.delete(h);
                resolve(recvAt - sendAt);
              }
            }
            opp.handlers.add(h);
          });
          mover.ws.send(JSON.stringify({ type: "move", gameId: g.id, move: MOVES[ply % MOVES.length] }));
          totalMessagesSent++;
          const [ackMs, delivMs] = await Promise.all([waitAck, waitDeliv]);
          moveAckTimes.push(ackMs);
          moveDeliveryTimes.push(delivMs);
        }

        // Cleanly finish game via resign so DB persistence & cleanup are exercised too
        const waitOver = Promise.all(
          [g.white, g.black].map(
            (p) =>
              new Promise((resolve) => {
                const timer = setTimeout(() => { p.handlers.delete(h); resolve(); }, 15_000);
                function h(msg) {
                  if (msg.type === "game_over" && msg.gameId === g.id) {
                    clearTimeout(timer);
                    p.handlers.delete(h);
                    resolve();
                  }
                }
                p.handlers.add(h);
              }),
          ),
        );
        if (g.white.open) {
          g.white.ws.send(JSON.stringify({ type: "resign", gameId: g.id }));
          totalMessagesSent++;
        }
        await waitOver;
        completedGames++;
      } catch {
        errors++;
      }
    }),
  );

  const gameplayDurationSec = Math.max(0.001, (performance.now() - gameplayStart) / 1000);
  const totalStageDurationSec = Math.max(0.001, (performance.now() - stageStart) / 1000);

  // Close all sockets cleanly
  for (const c of clients) {
    c.closingIntentionally = true;
    try {
      c.ws.close();
    } catch {
      /* ignore */
    }
  }
  await sleep(600);
  sampling = false;
  await sampler;

  const totalMessages = totalMessagesSent + totalMessagesReceived;
  const totalOperations = successfulConnections + validGames.length * PLIES_PER_GAME;

  return {
    targetConnections: stageConnections,
    targetGames,
    successfulConnections,
    failedConnections,
    connectionSuccessRatePct: Number(((successfulConnections / stageConnections) * 100).toFixed(2)),
    peakActiveConnections,
    activeGamesCreated: validGames.length,
    completedGames,
    unexpectedDisconnects,
    errors,
    errorRatePct: Number(((errors / Math.max(1, totalOperations)) * 100).toFixed(3)),
    totalMessagesSent,
    totalMessagesReceived,
    totalMessagesProcessed: totalMessages,
    messagesPerSecOverall: Number((totalMessages / totalStageDurationSec).toFixed(1)),
    messagesPerSecGameplayPhase: Number(((validGames.length * PLIES_PER_GAME * 3) / gameplayDurationSec).toFixed(1)),
    stageDurationSec: Number(totalStageDurationSec.toFixed(2)),
    gameplayDurationSec: Number(gameplayDurationSec.toFixed(2)),
    latency: {
      connectionEstablishMs: summarize(connectTimes),
      gameInitMs: summarize(gameInitTimes),
      moveSenderAckMs: summarize(moveAckTimes),
      moveOpponentDeliveryMs: summarize(moveDeliveryTimes),
    },
    resources: {
      serverCpuPct: summarize(cpuSamples),
      serverRssMb: summarize(memSamples),
      redisUsedMemoryMb: summarize(redisMemSamples),
      redisOpsPerSec: summarize(redisOpsSamples),
    },
  };
}

const maxNeeded = Math.max(...STAGES);
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 10 });
const redis = new Redis(REDIS_URL);

console.error(`Provisioning ${maxNeeded} benchmark users in staging PostgreSQL...`);
const users = await provisionUsers(pool, maxNeeded);
console.error(`Provisioned ${users.length} users. Starting progressive stages: ${STAGES.join(", ")}`);

const stages = [];
for (const n of STAGES) {
  console.error(`\n--- Running stage: ${n} concurrent connections (${Math.floor(n / 2)} concurrent games) ---`);
  const res = await runStage(n, users, redis);
  stages.push(res);
  console.error(
    `  conn=${res.successfulConnections}/${n} (${res.connectionSuccessRatePct}%) games=${res.activeGamesCreated}/${res.targetGames} completed=${res.completedGames} ` +
      `deliv_p50=${res.latency.moveOpponentDeliveryMs.p50}ms p95=${res.latency.moveOpponentDeliveryMs.p95}ms p99=${res.latency.moveOpponentDeliveryMs.p99}ms ` +
      `msg/s=${res.messagesPerSecGameplayPhase} cpu_max=${res.resources.serverCpuPct.max}% rss_max=${res.resources.serverRssMb.max}MB err=${res.errors}`,
  );
  // Brief cool-down between stages so previous finished games & sockets settle
  await sleep(1500);
}

// Cleanup benchmark rows
await pool.query(`DELETE FROM games WHERE white_id = ANY($1::text[])`, [users.map((u) => u.id)]);
await pool.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [users.map((u) => u.id)]);
await pool.end();
await redis.quit();

console.log(
  JSON.stringify(
    {
      testName: "progressive_scalability_benchmark",
      timestamp: new Date().toISOString(),
      environment: DOCKER_CONTAINER ? `docker-container-${DOCKER_CONTAINER}` : "local-staging-node24-redis7-postgres17",
      stages,
    },
    null,
    2,
  ),
);
