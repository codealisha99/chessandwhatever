import { after, test } from "node:test";
import assert from "node:assert/strict";
import { cache, closeRedis } from "./redis.ts";

after(() => closeRedis());

test("cache fallback handles errors gracefully without throwing", async () => {
  // When Redis is unreachable in local unit test environment, getLeaderboard/getStats catch and return null
  const leaderboard = await cache.getLeaderboard();
  assert.equal(leaderboard, null, "Should return null on cache miss/unreachable Redis");

  const stats = await cache.getStats();
  assert.equal(stats, null, "Should return null on cache miss/unreachable Redis");
});
