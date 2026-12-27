import { closeDb } from '../src/db.js';
import { migrate } from '../src/migrate.js';

await migrate();
await closeDb();
console.log('schema is up to date');
