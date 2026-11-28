import fs from 'node:fs';

const BASE_URL = process.env.BASE_URL || 'https://chessandwhatever.codealisha99.workers.dev';
const COUNT = parseInt(process.env.COUNT || '100', 10);
const OUTPUT_FILE = './tests/performance/k6/tokens.json';

console.log(`Pre-provisioning ${COUNT} guest tokens against ${BASE_URL}...`);

async function createGuest() {
  const res = await fetch(`${BASE_URL}/api/auth/guest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  if (res.status === 429) {
    console.log('  Hit 429 rate limit. Cooling down 20s...');
    await new Promise((r) => setTimeout(r, 20000));
    return createGuest();
  }
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(`Failed to create guest: ${JSON.stringify(data)}`);
  return { token: data.data.token, user: data.data.user };
}

async function main() {
  let existing = [];
  if (fs.existsSync(OUTPUT_FILE)) {
    try {
      existing = JSON.parse(fs.readFileSync(OUTPUT_FILE, 'utf8'));
      console.log(`Loaded ${existing.length} existing tokens from ${OUTPUT_FILE}`);
    } catch {
      existing = [];
    }
  }

  const needed = COUNT - existing.length;
  if (needed <= 0) {
    console.log(`Already have ${existing.length} tokens. Nothing to provision.`);
    return;
  }

  console.log(`Provisioning ${needed} more tokens...`);
  for (let i = 0; i < needed; i++) {
    const account = await createGuest();
    existing.push(account);
    process.stdout.write(`\rProgress: ${existing.length}/${COUNT}`);
    // gentle pacing (1.5s between requests to stay below 20/min or ride sliding window)
    await new Promise((r) => setTimeout(r, 1200));
  }

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(existing, null, 2));
  console.log(`\nSaved ${existing.length} tokens to ${OUTPUT_FILE}`);
}

main().catch((err) => {
  console.error('Provisioning error:', err);
  process.exit(1);
});
