// Stand-in fixer: rewrites double-quoted strings in src/*.js to single quotes.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

for (const name of readdirSync('src')) {
  if (!name.endsWith('.js')) continue;
  const file = `src/${name}`;
  const before = readFileSync(file, 'utf8');
  const after = before.replace(/"([^"\n]*)"/g, "'$1'");
  if (after !== before) {
    writeFileSync(file, after);
    console.log(`fixed ${file}`);
  }
}
